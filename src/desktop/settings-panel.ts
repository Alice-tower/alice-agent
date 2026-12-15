import { element } from "./request-ui.ts";

interface SettingsSection {
  readonly busy: boolean;
  connect?(): Promise<void>;
  load?(): Promise<void>;
  discardDraft(): void;
  reset(): void;
}

export class SettingsPanel {
  readonly #dialog = element<HTMLDialogElement>("settings-dialog");
  readonly #nav = element("settings-nav");
  readonly #close = element<HTMLButtonElement>("close-settings");
  readonly #sections: Readonly<Record<string, SettingsSection>>;
  readonly #discardConnection: () => void;

  constructor(sections: Record<string, SettingsSection>, discardConnection: () => void) {
    this.#sections = sections;
    this.#discardConnection = discardConnection;
    this.#close.addEventListener("click", () => { if (!this.#close.disabled) this.close(); });
    this.#dialog.addEventListener("cancel", event => {
      event.preventDefault();
      if (!this.#close.disabled) this.close();
    });
    for (const button of this.#nav.querySelectorAll<HTMLButtonElement>("button[data-section]")) {
      button.addEventListener("click", () => {
        const id = button.dataset.section ?? "backend";
        this.#select(id, true);
        void this.#sections[id]?.load?.();
      });
    }
  }

  get busy() { return Object.values(this.#sections).some(section => section.busy); }
  get opened() { return this.#dialog.open; }

  updateControls(connecting: boolean) {
    this.#close.disabled = connecting || this.busy;
    // The model editor locks its own controls but allows switching categories.
    const locked = connecting || Object.entries(this.#sections).some(([id, section]) => id !== "models" && section.busy);
    for (const button of this.#nav.querySelectorAll<HTMLButtonElement>("button")) button.disabled = locked;
  }

  open() {
    this.#select("backend");
    if (!this.#dialog.open) this.#dialog.showModal();
  }

  close() {
    if (!this.#dialog.open) return;
    this.#discardConnection();
    for (const section of Object.values(this.#sections)) section.discardDraft();
    this.#dialog.close();
  }

  reset(connected: boolean) {
    for (const section of Object.values(this.#sections)) {
      if (connected && section.connect) void section.connect();
      else section.reset();
    }
    this.#dialog.close();
  }

  #select(id: string, focus = false) {
    for (const button of this.#nav.querySelectorAll<HTMLButtonElement>("button[data-section]")) {
      const active = button.dataset.section === id;
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
      const section = element(button.getAttribute("aria-controls") ?? "");
      section.hidden = !active;
      if (active && focus) section.querySelector<HTMLElement>("h2")?.focus();
    }
  }
}
