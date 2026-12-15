import { DEFAULT_COMPRESSION_THRESHOLD, MAX_COMPRESSION_K, TOKENS_PER_K } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { element } from "./request-ui.ts";

export class CompressionSettings {
  readonly #form = element<HTMLFormElement>("compression-form");
  readonly #slider = element<HTMLInputElement>("compression-slider");
  readonly #input = element<HTMLInputElement>("compression-threshold");
  readonly #save = element<HTMLButtonElement>("save-compression-settings");
  readonly #reload = element<HTMLButtonElement>("reload-compression-settings");
  readonly #feedback = element("compression-feedback");
  readonly #bridge: DesktopBridge;
  readonly #onThreshold: (tokens: number | undefined) => void;
  readonly #onBusyChanged: () => void;
  #generation = 0;
  #saved: number | undefined;
  #saving = false;

  constructor(bridge: DesktopBridge, onThreshold: (tokens: number | undefined) => void, onBusyChanged: () => void) {
    this.#bridge = bridge;
    this.#onThreshold = onThreshold;
    this.#onBusyChanged = onBusyChanged;
    for (const input of [this.#slider, this.#input]) {
      input.min = "1";
      input.max = String(MAX_COMPRESSION_K);
      input.step = "1";
    }
    this.#slider.addEventListener("input", () => {
      this.#input.value = this.#slider.value;
      this.#message();
    });
    this.#input.addEventListener("input", () => {
      if (this.#input.validity.valid) this.#slider.value = this.#input.value;
      this.#message();
    });
    this.#reload.addEventListener("click", () => { void this.connect(); });
    this.#form.addEventListener("submit", event => {
      event.preventDefault();
      if (!this.#saving && this.#saved !== undefined && this.#form.reportValidity()) {
        void this.#submit(this.#input.valueAsNumber * TOKENS_PER_K);
      }
    });
  }

  get busy() { return this.#saving; }

  #message(text = "", error = false) {
    this.#feedback.textContent = text;
    this.#feedback.dataset.error = String(error);
  }

  #disable(disabled: boolean) {
    this.#slider.disabled = this.#input.disabled = this.#save.disabled = disabled;
  }

  discardDraft() {
    if (this.#saved === undefined) return;
    this.#input.value = this.#slider.value = String(this.#saved / TOKENS_PER_K);
    this.#message();
  }

  reset() {
    this.#generation++;
    this.#saving = false;
    this.#saved = undefined;
    this.#onThreshold(undefined);
    this.#input.value = "";
    this.#slider.value = String(DEFAULT_COMPRESSION_THRESHOLD / TOKENS_PER_K);
    this.#disable(true);
    this.#reload.hidden = true;
    this.#message();
  }

  async connect() {
    this.reset();
    const generation = this.#generation;
    this.#message("正在读取…");
    try {
      const result = await this.#bridge.compressionSettings();
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.#saved = result.value.thresholdTokens;
      this.#onThreshold(this.#saved);
      this.discardDraft();
      this.#disable(false);
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#message(error instanceof Error ? error.message : "读取压缩设置失败。", true);
      this.#reload.hidden = false;
    }
  }

  async #submit(thresholdTokens: number) {
    const generation = this.#generation;
    this.#saving = true;
    this.#disable(true);
    this.#onBusyChanged();
    this.#message("正在保存…");
    try {
      const result = await this.#bridge.saveCompressionSettings({ thresholdTokens });
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.#saved = result.value.thresholdTokens;
      this.#onThreshold(this.#saved);
      this.discardDraft();
      this.#message("已保存，底栏已更新。");
    } catch (error) {
      if (generation === this.#generation) this.#message(error instanceof Error ? error.message : "保存压缩设置失败。", true);
    } finally {
      if (generation === this.#generation) {
        this.#saving = false;
        this.#disable(false);
        this.#onBusyChanged();
      }
    }
  }
}
