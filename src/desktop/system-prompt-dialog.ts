import { SystemPromptInputSchema, type SystemPromptInput } from "../api/contracts.ts";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

export class SystemPromptDialog {
  readonly #dialog = element<HTMLDialogElement>("system-prompt-dialog");
  readonly #form = element<HTMLFormElement>("system-prompt-form");
  readonly #title = element("system-prompt-title");
  readonly #note = element("system-prompt-note");
  readonly #fields = element<HTMLFieldSetElement>("system-prompt-fields");
  readonly #name = element<HTMLInputElement>("system-prompt-name");
  readonly #content = element<HTMLTextAreaElement>("system-prompt-content");
  readonly #count = element("system-prompt-count");
  readonly #feedback = element("system-prompt-error");
  readonly #cancel = element<HTMLButtonElement>("system-prompt-cancel");
  readonly #submit = element<HTMLButtonElement>("system-prompt-submit");

  constructor() {
    this.#cancel.addEventListener("click", () => this.close());
    this.#dialog.addEventListener("cancel", event => {
      event.preventDefault();
      if (!this.#submit.disabled) this.close();
    });
    this.#content.addEventListener("input", () => this.#updateCount());
  }

  #updateCount() { this.#count.textContent = `${Array.from(this.#content.value).length} 字`; }

  edit(prompt: SystemPromptInput | undefined, save: (input: SystemPromptInput) => void) {
    this.#title.textContent = prompt ? "编辑系统提示词" : "新增系统提示词";
    this.#note.textContent = prompt ? "保存后，所有启用此提示词的用途都会在后续任务中使用新正文。"
      : "新增提示词默认关闭。保存后可在右侧「组装规则」中按用途启用。";
    this.#fields.hidden = false;
    this.#name.value = prompt?.displayName ?? "";
    this.#content.value = prompt?.content ?? "";
    this.#updateCount();
    this.#submit.textContent = "保存";
    this.#submit.className = "settings-primary";
    this.#form.onsubmit = event => {
      event.preventDefault();
      const result = SystemPromptInputSchema.safeParse({ displayName: this.#name.value, content: this.#content.value });
      if (!result.success) {
        const issue = result.error.issues[0];
        const nameError = issue?.path[0] === "displayName";
        this.error(nameError ? "请输入有效的显示名称。" : issue?.message ?? "请输入提示词正文。");
        (nameError ? this.#name : this.#content).focus();
        return;
      }
      save(result.data);
    };
    this.#dialog.showModal();
    this.#name.focus();
  }

  confirmDelete(name: string, remove: () => void) {
    this.#title.textContent = "删除系统提示词";
    this.#note.textContent = `确定删除「${name}」？所有用途都会移除这条提示词。此操作无法撤销。`;
    this.#fields.hidden = true;
    this.#submit.textContent = "确认删除";
    this.#submit.className = "settings-danger";
    this.#form.onsubmit = event => { event.preventDefault(); remove(); };
    this.#dialog.showModal();
    this.#cancel.focus();
  }

  get open() { return this.#dialog.open; }

  setSaving(saving: boolean) {
    this.#fields.disabled = this.#submit.disabled = this.#cancel.disabled = saving;
    if (saving) this.#feedback.hidden = true;
    else if (this.open) (this.#fields.hidden ? this.#cancel : this.#content).focus();
  }

  error(message: string) {
    this.#feedback.textContent = message;
    this.#feedback.hidden = false;
  }

  close() {
    this.#dialog.close();
    this.#form.onsubmit = null;
    this.#form.reset();
    this.#feedback.hidden = true;
    this.#note.textContent = "";
  }
}
