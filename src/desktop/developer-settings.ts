import type { DeveloperSettings as Settings } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { element } from "./request-ui.ts";

export class DeveloperSettings {
  readonly #form = element<HTMLFormElement>("developer-form");
  readonly #feedback = element("developer-feedback");
  readonly #timeout = element<HTMLInputElement>("client-session-timeout");
  readonly #save = element<HTMLButtonElement>("save-developer-settings");
  readonly #bridge: DesktopBridge;
  readonly #onBusyChanged: () => void;
  #saved: Settings | undefined;
  #generation = 0;
  #busy = false;

  constructor(bridge: DesktopBridge, onBusyChanged: () => void) {
    this.#bridge = bridge;
    this.#onBusyChanged = onBusyChanged;
    this.#controls();
    this.#form.addEventListener("submit", event => {
      event.preventDefault();
      if (this.#saved && this.#form.reportValidity()) {
        void this.#request({ clientSessionTimeoutSeconds: this.#timeout.valueAsNumber });
      }
    });
  }

  get busy() { return this.#busy; }

  load() { return this.#request(); }

  reset() {
    this.#generation++;
    this.#busy = false;
    this.#saved = undefined;
    this.discardDraft();
    this.#controls();
  }

  discardDraft() {
    this.#timeout.value = this.#saved ? String(this.#saved.clientSessionTimeoutSeconds) : "";
    this.#message();
  }

  #controls() {
    this.#timeout.disabled = this.#save.disabled = this.#busy || !this.#saved;
  }

  #message(message = "", failed = false) {
    this.#feedback.textContent = message;
    this.#feedback.hidden = !message;
    this.#feedback.dataset.error = String(failed);
  }

  async #request(input?: Settings) {
    if (this.#busy) return;
    const generation = this.#generation;
    this.#busy = true;
    this.#message();
    this.#controls();
    this.#onBusyChanged();
    try {
      const result = input ? await this.#bridge.saveDeveloperSettings(input) : await this.#bridge.developerSettings();
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.#saved = result.value;
      this.discardDraft();
      if (input) this.#message("已保存，连接超时立即生效。");
    } catch (error) {
      if (generation !== this.#generation) return;
      const fallback = input ? "无法保存开发者选项。" : "无法读取开发者选项。";
      this.#message(error instanceof Error ? error.message : fallback, true);
    } finally {
      if (generation === this.#generation) {
        this.#busy = false;
        this.#controls();
        this.#onBusyChanged();
      }
    }
  }
}
