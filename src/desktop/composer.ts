import { MAX_IMAGE_BYTES, MAX_MESSAGE_IMAGES, type ModelRequestScope } from "../api/contracts.ts";
import { thumbnail, closeImage } from "./chat-images.ts";
import { button, element } from "./request-ui.ts";

interface ComposerControls {
  connected: boolean;
  canSend: boolean;
  active: boolean;
  canCancel: boolean;
  sending: boolean;
  uploading: boolean;
}

interface Draft { text: string; files: File[]; revision: number }

export class Composer {
  readonly #form = element<HTMLFormElement>("message-form");
  readonly #input = element<HTMLTextAreaElement>("message-input");
  readonly #send = element<HTMLButtonElement>("send");
  readonly #cancel = element<HTMLButtonElement>("cancel");
  readonly #attach = element<HTMLButtonElement>("attach-images");
  readonly #picker = element<HTMLInputElement>("image-files");
  readonly #tray = element("draft-images");
  readonly #count = element("image-count");
  readonly #drafts = new Map<ModelRequestScope | undefined, Draft>();
  #scope?: ModelRequestScope;
  #files: File[] = [];
  #revision = 0;
  #nextRevision = 0;
  #canSend = false;

  constructor(send: (text: string, revision: number, files: File[]) => void, cancel: () => void, error: (message: string) => void) {
    this.#input.addEventListener("input", () => this.#edited());
    this.#input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!this.#send.disabled) this.#form.requestSubmit();
    });
    this.#form.addEventListener("submit", event => {
      event.preventDefault();
      if (!this.#send.disabled) send(this.text, this.#revision, [...this.#files]);
    });
    this.#cancel.addEventListener("click", () => { if (!this.#cancel.disabled) cancel(); });

    const add = (files: FileList) => {
      if (this.#attach.disabled || !files.length) return;
      if (this.#files.length + files.length > MAX_MESSAGE_IMAGES) return error(`每条消息最多添加 ${MAX_MESSAGE_IMAGES} 张图片。`);
      for (const file of files) {
        if (!/^image\/(jpeg|png|gif|webp)$/i.test(file.type)) return error("请选择 JPEG、PNG、GIF 或 WebP 图片。");
        if (!file.size || file.size > MAX_IMAGE_BYTES) return error("图片为空或超过 20 MiB。");
      }
      this.#files.push(...files);
      this.#renderFiles();
      this.#edited();
      this.focus();
    };
    this.#attach.addEventListener("click", () => this.#picker.click());
    this.#picker.addEventListener("change", () => {
      if (this.#picker.files) add(this.#picker.files);
      this.#picker.value = "";
    });
    this.#form.addEventListener("paste", event => {
      if (!event.clipboardData?.files.length) return;
      event.preventDefault();
      add(event.clipboardData.files);
    });
    this.#form.addEventListener("dragover", event => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (!this.#attach.disabled) this.#form.classList.add("dragging");
    });
    this.#form.addEventListener("dragleave", event => {
      if (!(event.relatedTarget instanceof Node && this.#form.contains(event.relatedTarget))) this.#form.classList.remove("dragging");
    });
    this.#form.addEventListener("drop", event => {
      this.#form.classList.remove("dragging");
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      add(event.dataTransfer.files);
    });
  }

  get draft() { return { text: this.text, files: [...this.#files] }; }
  get text() { return this.#input.value.trim(); }
  focus() { this.#input.focus(); }

  select(scope: ModelRequestScope | undefined) {
    if (scope === this.#scope) return;
    const previous = this.#scope;
    this.#scope = scope;
    closeImage();
    if (this.#files.length || this.#input.value) {
      this.#drafts.set(previous, { text: this.#input.value, files: this.#files, revision: this.#revision });
    }
    // Before any ordinary chat exists its draft belongs to the first one created.
    const key = scope !== "persistent-chat" && this.#drafts.has(undefined) ? undefined : scope;
    this.#restore(this.#drafts.get(key));
    this.#drafts.delete(key);
  }

  reset() {
    this.#drafts.clear();
    this.#scope = undefined;
    closeImage();
    this.#restore();
  }

  #restore(draft?: Draft) {
    this.#input.value = draft?.text ?? "";
    this.#files = draft?.files ?? [];
    this.#revision = draft?.revision ?? ++this.#nextRevision;
    this.#renderFiles();
    this.#updateSend();
  }

  confirm(text: string, revision: number) {
    if (this.#revision === revision && this.text === text) this.#restore();
  }

  updateControls({ connected, canSend, active, canCancel, sending, uploading }: ComposerControls) {
    this.#input.disabled = !connected;
    this.#attach.disabled = !connected || (sending && this.#files.length > 0);
    for (const remove of this.#tray.querySelectorAll<HTMLButtonElement>(".remove-image")) {
      remove.disabled = this.#attach.disabled;
    }
    this.#canSend = connected && canSend;
    this.#updateSend();
    this.#cancel.hidden = !active && !uploading;
    this.#cancel.textContent = uploading ? "取消发送" : "停止";
    this.#cancel.disabled = !connected || !(canCancel || uploading);
  }

  #renderFiles() {
    this.#tray.hidden = !this.#files.length;
    this.#count.textContent = this.#files.length ? `${this.#files.length} / ${MAX_MESSAGE_IMAGES}` : "";
    this.#tray.replaceChildren(...this.#files.map((file, index) => {
      const item = document.createElement("div");
      const remove = button("×", () => {
        this.#files.splice(index, 1);
        this.#renderFiles();
        this.#edited();
        this.focus();
      });
      remove.className = "remove-image";
      remove.setAttribute("aria-label", `移除第 ${index + 1} 张图片`);
      item.append(thumbnail(file, file.name), remove);
      return item;
    }));
  }

  #edited() {
    this.#revision = ++this.#nextRevision;
    this.#updateSend();
  }

  #updateSend() {
    this.#send.disabled = !this.#canSend || !(this.text || this.#files.length);
  }
}
