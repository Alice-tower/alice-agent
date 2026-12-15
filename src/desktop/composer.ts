import { element } from "./request-ui.ts";

interface ComposerControls {
  connected: boolean;
  canSend: boolean;
  active: boolean;
  canCancel: boolean;
}

export class Composer {
  readonly #form = element<HTMLFormElement>("message-form");
  readonly #input = element<HTMLTextAreaElement>("message-input");
  readonly #send = element<HTMLButtonElement>("send");
  readonly #cancel = element<HTMLButtonElement>("cancel");
  #revision = 0;
  #canSend = false;

  constructor(send: (text: string, revision: number) => void, cancel: () => void) {
    this.#input.addEventListener("input", () => this.#edited());
    this.#input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!this.#send.disabled) this.#form.requestSubmit();
    });
    this.#form.addEventListener("submit", event => {
      event.preventDefault();
      if (!this.#send.disabled) send(this.text, this.#revision);
    });
    this.#cancel.addEventListener("click", () => { if (!this.#cancel.disabled) cancel(); });
  }

  get text() { return this.#input.value.trim(); }

  focus() { this.#input.focus(); }

  prefill(text: string) {
    this.#input.value = text;
    this.#edited();
    this.focus();
  }

  reset() {
    this.#input.value = "";
    this.#edited();
  }

  confirm(text: string, revision: number) {
    // An acknowledgement may arrive after the user already began another draft.
    if (this.#revision === revision && this.text === text) this.reset();
  }

  updateControls({ connected, canSend, active, canCancel }: ComposerControls) {
    this.#input.disabled = !connected;
    this.#canSend = connected && canSend;
    this.#send.disabled = !this.#canSend || !this.text;
    this.#cancel.hidden = !active;
    this.#cancel.disabled = !connected || !canCancel;
  }

  #edited() {
    this.#revision++;
    this.#send.disabled = !this.#canSend || !this.text;
  }
}
