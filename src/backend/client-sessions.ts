import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS, DeveloperSettingsSchema, type DeveloperSettings, type ClientSessionInput, type ClientSessionResult } from "../api/contracts.ts";

const ATTEMPT_RETENTION_MS = 30_000;

export interface DeveloperSettingsStore {
  load(): Promise<DeveloperSettings>;
  save(settings: DeveloperSettings): Promise<void>;
}

export class ClientSessionError extends Error {
  readonly status = 410;
  readonly code = "client-session-invalid";
  constructor() { super("客户端连接已失效，请重新连接。"); }
}

interface ActiveSession {
  attemptId: string;
  credential: string;
  occupancyId: string;
  deadline: number;
  controller: AbortController;
}

/** One in-memory owner. Only heartbeat renews it; retirement never cancels business work. */
export class ClientSessions {
  readonly #now: () => number;
  readonly #settingsStore: DeveloperSettingsStore | undefined;
  #timeoutMs = DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS * 1_000;
  #settingsWrite: Promise<void> = Promise.resolve();
  readonly #retiredAttempts = new Map<string, number>();
  #active: ActiveSession | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(now: () => number = () => performance.now(), settingsStore?: DeveloperSettingsStore) {
    this.#now = now; this.#settingsStore = settingsStore;
  }

  async initialize(): Promise<void> {
    if (this.#settingsStore) this.#timeoutMs = (await this.#settingsStore.load()).clientSessionTimeoutSeconds * 1_000;
  }

  developerSettings(): DeveloperSettings { return { clientSessionTimeoutSeconds: this.#timeoutMs / 1_000 }; }

  saveDeveloperSettings(input: DeveloperSettings): Promise<DeveloperSettings> {
    const settings = DeveloperSettingsSchema.parse(input);
    const operation = this.#settingsWrite.then(async () => {
      await this.#settingsStore?.save(settings);
      // Expire against the previous limit before changing it: increasing the
      // setting must not revive a lease that has already expired.
      this.#expire();
      const timeoutMs = settings.clientSessionTimeoutSeconds * 1_000;
      if (this.#active) this.#active.deadline += timeoutMs - this.#timeoutMs;
      this.#timeoutMs = timeoutMs;
      this.#expire(); this.#schedule();
      return this.developerSettings();
    });
    this.#settingsWrite = operation.then(() => {}, () => {});
    return operation;
  }

  acquire(input: ClientSessionInput): ClientSessionResult {
    this.#expire();
    if (this.#retiredAttempts.has(input.attemptId)) throw new ClientSessionError();
    if (this.#active?.attemptId === input.attemptId) return { status: "connected", credential: this.#active.credential, timeoutSeconds: this.#timeoutMs / 1_000 };
    if (this.#active && input.replaceOccupancyId !== this.#active.occupancyId) {
      return { status: "occupied", occupancyId: this.#active.occupancyId };
    }
    this.#retire();
    const active: ActiveSession = {
      attemptId: input.attemptId, credential: randomBytes(32).toString("hex"), occupancyId: randomUUID(),
      deadline: this.#now() + this.#timeoutMs, controller: new AbortController(),
    };
    this.#active = active;
    this.#schedule();
    return { status: "connected", credential: active.credential, timeoutSeconds: this.#timeoutMs / 1_000 };
  }

  require(credential: string | undefined): AbortSignal {
    this.#expire();
    const active = this.#active;
    if (!active || !credential || !/^[a-f0-9]{64}$/.test(credential)
      || !timingSafeEqual(Buffer.from(credential), Buffer.from(active.credential))) throw new ClientSessionError();
    return active.controller.signal;
  }

  heartbeat(credential: string | undefined): void {
    this.require(credential);
    this.#active!.deadline = this.#now() + this.#timeoutMs;
    this.#schedule();
  }

  release(credential: string | undefined): void { this.require(credential); this.#retire(); }
  cancelAttempt(attemptId: string): void {
    this.#expire();
    if (this.#active?.attemptId === attemptId) this.#retire();
    this.#retiredAttempts.set(attemptId, this.#now() + ATTEMPT_RETENTION_MS);
  }
  close(): void { this.#retire(); this.#retiredAttempts.clear(); }

  #expire(): void {
    const now = this.#now();
    // Connection attempts retry for at most 15s. Keep retired attempts beyond that window.
    for (const [id, until] of this.#retiredAttempts) if (now >= until) this.#retiredAttempts.delete(id);
    if (this.#active && now >= this.#active.deadline) this.#retire();
  }

  #retire(): void {
    clearTimeout(this.#timer); this.#timer = undefined;
    const previous = this.#active;
    this.#active = undefined;
    if (previous) {
      this.#retiredAttempts.set(previous.attemptId, this.#now() + ATTEMPT_RETENTION_MS);
      previous.controller.abort();
    }
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    if (!this.#active) return;
    this.#timer = setTimeout(() => {
      this.#expire();
      if (this.#active) this.#schedule();
    }, Math.max(1, this.#active.deadline - this.#now()));
    this.#timer.unref();
  }
}
