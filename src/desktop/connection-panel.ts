import type { ServerInfo } from "../api/contracts.ts";
import type { ConnectionState, ConnectResult, DesktopBridge } from "./bridge.ts";
import { RendererSession, StaleBackendResponse } from "./renderer-session.ts";
import { element } from "./request-ui.ts";
import type { SettingsPanel } from "./settings-panel.ts";

interface Workspace {
  enter(info: ServerInfo): Promise<void>;
  clear(): void;
  startConnecting(): void;
  updateControls(): void;
}

export class ConnectionPanel {
  readonly #bridge: DesktopBridge;
  readonly #session: RendererSession;
  readonly #settings: SettingsPanel;
  readonly #workspace: Workspace;
  readonly #form = element<HTMLFormElement>("connection-form");
  readonly #setup = element<HTMLDialogElement>("connection-dialog");
  readonly #occupied = element<HTMLDialogElement>("occupied-dialog");
  readonly #disconnected = element<HTMLDialogElement>("disconnected-dialog");
  readonly #takeover = element<HTMLButtonElement>("takeover");
  readonly #cancel = element<HTMLButtonElement>("cancel-connect");
  readonly #closeSetup = element<HTMLButtonElement>("close-setup");
  readonly #url = element<HTMLInputElement>("backend-url");
  readonly #token = element<HTMLInputElement>("access-token");
  readonly #submit = element<HTMLButtonElement>("connect");
  readonly #error = element("connection-error");
  #connecting = false;
  #configured = false;
  #entered = false;
  #connected = false;
  #savedUrl = "";
  #candidateUrl = "";
  #occupancyId: string | undefined;

  constructor(bridge: DesktopBridge, session: RendererSession, settings: SettingsPanel, workspace: Workspace) {
    this.#bridge = bridge;
    this.#session = session;
    this.#settings = settings;
    this.#workspace = workspace;
    this.#url.addEventListener("input", () => this.#updateTokenHint());
    this.#form.addEventListener("submit", event => { event.preventDefault(); void this.#connect(); });
    element("open-settings").addEventListener("click", () => { this.discardDraft(); this.#open(); });
    this.#setup.addEventListener("cancel", event => event.preventDefault());
    this.#takeover.addEventListener("click", () => { void this.#respondToOccupancy(true); });
    this.#cancel.addEventListener("click", () => { void this.#respondToOccupancy(false); });
    this.#occupied.addEventListener("cancel", event => { event.preventDefault(); void this.#respondToOccupancy(false); });
    this.#disconnected.addEventListener("cancel", event => event.preventDefault());
    element("reconnect").addEventListener("click", () => { this.#disconnected.close(); void this.initialize(); });
    for (const id of ["close-client", "close-setup"]) element(id).addEventListener("click", () => { void bridge.close(); });
    bridge.onConnection(state => this.#onConnection(state));
  }

  get connected() { return this.#connected; }
  get ready() { return this.#entered && this.#connected && !this.#connecting; }

  discardDraft() {
    this.#token.value = "";
    this.#url.value = this.#savedUrl;
    this.#showError();
  }

  updateControls() {
    this.#submit.disabled = this.#connecting || this.#settings.busy || this.#occupied.open;
    this.#takeover.disabled = this.#cancel.disabled = this.#connecting;
    this.#closeSetup.hidden = this.#entered;
    this.#url.disabled = this.#token.disabled = this.#connecting;
    this.#submit.textContent = this.#connecting ? "连接中…" : this.#entered ? "保存并连接" : "连接";
    this.#settings.updateControls(this.#connecting);
  }

  #updateTokenHint() {
    const sameBackend = this.#url.value.trim().replace(/\/+$/, "") === this.#savedUrl;
    this.#token.placeholder = this.#configured && sameBackend ? "留空使用已保存的令牌" : "";
  }

  #open() {
    this.#token.value = "";
    this.#updateTokenHint();
    if (this.#entered) {
      element("settings-connection-slot").append(this.#form);
      this.#settings.open();
    } else {
      element("setup-connection-slot").append(this.#form);
      if (!this.#setup.open) this.#setup.showModal();
    }
    this.updateControls();
  }

  #showError(error?: unknown) {
    if (error instanceof StaleBackendResponse) return;
    this.#error.textContent = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    this.#error.hidden = !this.#error.textContent;
  }

  #failed(error: unknown) {
    if (error instanceof StaleBackendResponse || this.#disconnected.open) return;
    this.#open();
    this.#showError(error);
  }

  #setConnecting(value: boolean) {
    this.#connecting = value;
    this.updateControls();
  }

  async initialize() {
    let generation = this.#session.generation;
    try {
      const settings = await this.#session.unwrap(this.#bridge.settings());
      this.#savedUrl = this.#url.value = settings.baseUrl;
      this.#configured = settings.configured;
      if (settings.configured) {
        generation = this.#session.invalidate();
        this.#setConnecting(true);
        const restored = await this.#session.unwrap(this.#bridge.restore());
        this.#candidateUrl = this.#savedUrl;
        if (restored) { await this.#accept(restored); return; }
      }
      this.#open();
      if (settings.error) this.#showError(settings.error);
    } catch (error) { this.#failed(error); }
    finally { if (generation === this.#session.generation) this.#setConnecting(false); }
  }

  async #connect() {
    if (this.#connecting || this.#settings.busy) return;
    this.#setConnecting(true);
    const generation = this.#session.invalidate();
    this.#workspace.startConnecting();
    this.#showError();
    try {
      this.#candidateUrl = this.#url.value.trim().replace(/\/+$/, "");
      const input = { baseUrl: this.#candidateUrl, token: this.#token.value };
      await this.#accept(await this.#session.unwrap(this.#bridge.connect(input)));
    } catch (error) { this.#failed(error); }
    finally { if (generation === this.#session.generation) this.#setConnecting(false); }
  }

  async #accept(result: ConnectResult) {
    if (result.status === "occupied") {
      const changed = this.#occupancyId !== undefined && this.#occupancyId !== result.occupancyId;
      this.#occupancyId = result.occupancyId;
      const error = element("occupied-error");
      error.textContent = changed ? "占用此后端的客户端已变化，请重新确认是否踢掉。" : "";
      error.hidden = !changed;
      if (!this.#setup.open && !this.#settings.opened) this.#open();
      if (!this.#occupied.open) this.#occupied.showModal();
      return;
    }
    this.#occupancyId = undefined;
    this.#occupied.close();
    this.#savedUrl = this.#candidateUrl;
    this.#connected = this.#configured = this.#entered = true;
    this.#token.value = "";
    this.#setup.close();
    this.#settings.close();
    element("settings-current-url").textContent = this.#savedUrl;
    await this.#workspace.enter(result.info);
  }

  async #respondToOccupancy(takeover: boolean) {
    const id = this.#occupancyId;
    if (this.#connecting || !id) return;
    const generation = this.#session.generation;
    this.#setConnecting(true);
    try {
      if (takeover) await this.#accept(await this.#session.unwrap(this.#bridge.takeover(id)));
      else await this.#session.unwrap(this.#bridge.cancelConnect());
    } catch (error) {
      if (generation !== this.#session.generation) return;
      if (takeover) {
        this.#occupied.close();
        this.#occupancyId = undefined;
        this.#failed(error);
      } else this.#showError(error);
    } finally {
      if (generation === this.#session.generation) {
        if (!takeover) { this.#occupancyId = undefined; this.#occupied.close(); }
        this.#setConnecting(false);
      }
    }
  }

  #onConnection(connection: ConnectionState) {
    this.#connected = connection.state !== "disconnected";
    if (!this.#connected) {
      this.#session.invalidate();
      this.#connecting = this.#entered = false;
      this.#occupancyId = undefined;
      this.#token.value = "";
      this.#occupied.close();
      this.#setup.close();
      this.#workspace.clear();
      element("setup-connection-slot").append(this.#form);
      this.#showError();
      element("disconnected-message").textContent = connection.message ?? "无法连接后端，请重新连接。";
      if (!this.#disconnected.open) this.#disconnected.showModal();
    }
    const status = element("settings-connection-status");
    status.textContent = connection.state === "connected" ? "已连接" : this.#connected ? "重连中" : "未连接";
    status.dataset.state = connection.state;
    const notice = element("connection-description");
    notice.hidden = connection.state !== "reconnecting";
    notice.textContent = notice.hidden ? "" : connection.message ?? "重连中…";
    this.updateControls();
    this.#workspace.updateControls();
  }
}
