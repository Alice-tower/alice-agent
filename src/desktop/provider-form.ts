import { DEFAULT_VERTEX_LOCATION, ProviderInputSchema, ProviderTestInputSchema, type ProviderDetails, type ProviderInput, type ProviderTestInput } from "../api/contracts.ts";

export const VERTEX_PROVIDER_LABEL = "Google Vertex AI (Gemini)";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing provider form element: ${id}`);
  return found as T;
}

type CredentialMode = "keep" | "replace" | "remove";

/** Transient provider editor. Saved credential values are never loaded into it. */
export class ProviderForm {
  readonly form = element<HTMLFormElement>("provider-form");
  readonly cancel = element<HTMLButtonElement>("cancel-provider");
  readonly test = element<HTMLButtonElement>("test-provider");
  readonly #ui = {
    title: element<HTMLElement>("provider-form-title"), name: element<HTMLInputElement>("provider-name"),
    protocol: element<HTMLSelectElement>("provider-protocol"), protocolHint: element<HTMLElement>("provider-protocol-hint"),
    compatibility: element<HTMLElement>("provider-compatibility"),
    url: element<HTMLInputElement>("provider-url"), urlField: element<HTMLElement>("provider-url-field"),
    location: element<HTMLInputElement>("provider-location"), locationField: element<HTMLElement>("provider-location-field"),
    key: element<HTMLInputElement>("provider-key"), keyField: element<HTMLElement>("provider-key-field"),
    serviceAccountJson: element<HTMLTextAreaElement>("provider-service-account-json"),
    serviceAccountField: element<HTMLElement>("provider-service-account-field"),
    keyStatus: element<HTMLElement>("provider-key-status"), keyCaption: element<HTMLElement>("provider-key-caption"),
    keyState: element<HTMLElement>("provider-key-state"), keyLabel: element<HTMLElement>("provider-key-label"),
    replaceKey: element<HTMLButtonElement>("replace-provider-key"), removeKey: element<HTMLButtonElement>("remove-provider-key"),
    undoKey: element<HTMLButtonElement>("undo-provider-key"), keyHint: element<HTMLElement>("provider-key-hint"),
    tokenField: element<HTMLSelectElement>("provider-token-field"), save: element<HTMLButtonElement>("save-provider"),
    testFeedback: element<HTMLElement>("provider-test-feedback"), testScope: element<HTMLElement>("provider-test-scope"),
  };
  #editing: ProviderDetails | undefined;
  #protocolLocked = false;
  #mode: CredentialMode = "replace";
  #busy = false;

  constructor() {
    const ui = this.#ui;
    ui.replaceKey.addEventListener("click", () => {
      this.#changeCredential("replace");
      if (this.#isVertex) ui.serviceAccountJson.focus();
      else ui.key.focus();
    });
    ui.removeKey.addEventListener("click", () => this.#changeCredential("remove"));
    ui.undoKey.addEventListener("click", () => this.#changeCredential(this.#hasSavedCredential ? "keep" : "replace"));
    ui.url.addEventListener("input", () => this.#renderCredentialHint());
    ui.protocol.addEventListener("change", () => {
      const deepSeek = ui.protocol.value === "deepseek";
      if (!ui.url.value || ui.url.value === "https://api.deepseek.com") ui.url.value = deepSeek ? "https://api.deepseek.com" : "";
      if (!ui.name.value && deepSeek) ui.name.value = "DeepSeek";
      if (!ui.name.value && this.#isVertex) ui.name.value = VERTEX_PROVIDER_LABEL;
      ui.tokenField.value = deepSeek ? "max_tokens" : "both";
      this.#mode = this.#hasSavedCredential ? "keep" : "replace";
      this.#clearCredential();
      this.#render();
    });
    this.form.addEventListener("input", () => this.testFeedback());
    this.form.addEventListener("change", () => this.testFeedback());
  }

  get editingId() { return this.#editing?.id; }
  get #isVertex() { return this.#ui.protocol.value === "google-vertex"; }
  get #hasSavedCredential() {
    const provider = this.#editing;
    if (!provider || provider.protocol !== this.#ui.protocol.value) return false;
    return provider.protocol === "google-vertex" ? provider.hasServiceAccountJson : provider.hasApiKey;
  }
  get #savedChat() {
    const provider = this.#editing;
    return provider && provider.protocol !== "google-vertex" && provider.hasApiKey ? provider : undefined;
  }

  edit(provider: ProviderDetails | undefined, protocolLocked: boolean): void {
    this.#editing = provider;
    this.#protocolLocked = protocolLocked;
    const ui = this.#ui;
    const chat = provider?.protocol !== "google-vertex" ? provider : undefined;
    ui.title.textContent = provider ? "编辑供应商" : "添加供应商";
    ui.name.value = provider?.name ?? "";
    ui.protocol.value = provider?.protocol ?? "openai-chat";
    ui.url.value = chat?.baseUrl ?? "";
    ui.location.value = provider?.protocol === "google-vertex" ? provider.location : DEFAULT_VERTEX_LOCATION;
    ui.tokenField.value = chat?.maxTokensField ?? "both";
    this.#mode = this.#hasSavedCredential ? "keep" : "replace";
    this.#render();
    this.form.hidden = false;
    ui.name.focus();
  }

  discard(): void {
    this.#editing = undefined;
    this.#protocolLocked = false;
    this.#mode = "replace";
    this.form.reset();
    this.#clearCredential();
    this.form.hidden = true;
    this.testFeedback();
  }

  input(): ProviderInput {
    const testInput = this.testInput();
    const input = ProviderInputSchema.safeParse({
      ...testInput,
      name: this.#ui.name.value,
      ...(testInput.protocol === "google-vertex" ? {} : { maxTokensField: this.#ui.tokenField.value }),
    });
    if (!input.success) throw new Error(testInput.protocol === "google-vertex"
      ? "请填写供应商名称（最多 80 个字符）。"
      : "请填写供应商名称（最多 80 个字符），并检查输出长度参数。");
    return input.data;
  }

  testInput(): ProviderTestInput {
    const ui = this.#ui;
    if (this.#isVertex) {
      if (this.#mode !== "keep" && !ui.serviceAccountJson.value.trim()) throw new Error("请粘贴完整的服务账号 JSON。");
      const input = ProviderTestInputSchema.safeParse({
        protocol: "google-vertex",
        location: ui.location.value,
        ...(this.#mode === "keep" ? {} : { serviceAccountJson: ui.serviceAccountJson.value }),
      });
      if (!input.success) throw new Error("请检查 Vertex 区域和服务账号 JSON。");
      return input.data;
    }
    const input = ProviderTestInputSchema.safeParse({
      protocol: ui.protocol.value, baseUrl: ui.url.value.trim(),
      ...(this.#mode === "remove" ? { apiKey: "" } : this.#mode === "replace" ? { apiKey: ui.key.value } : {}),
    });
    if (!input.success) throw new Error("请检查 API 地址和密钥。地址仅支持 HTTP 或 HTTPS，不可包含凭据、查询参数或片段。");
    if (input.data.protocol === "deepseek" && this.#mode !== "keep" && !input.data.apiKey) throw new Error("DeepSeek 需要 API 密钥，请填写后重试。");
    if (this.#savedChat && this.#mode === "replace" && !ui.key.value.trim()) throw new Error(this.#hasSavedCredential
      ? "请填写新的 API 密钥，或取消更换。" : "请填写新的 API 密钥，或选择移除密钥。");
    return input.data;
  }

  testFeedback(message = "", error = false): void {
    const feedback = this.#ui.testFeedback;
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.dataset.error = String(error);
    if (message) feedback.scrollIntoView({ block: "nearest" });
  }

  controls(busy: boolean, testing: boolean): void {
    this.#busy = busy;
    this.#enableFields();
    this.#ui.save.textContent = busy && !testing ? "处理中…" : "保存供应商";
    this.test.textContent = testing ? "测试中…" : "测试连接";
    this.test.setAttribute("aria-busy", String(testing));
  }

  #clearCredential() {
    this.#ui.key.value = "";
    this.#ui.serviceAccountJson.value = "";
  }

  #changeCredential(mode: CredentialMode) {
    if (this.#busy) return;
    this.#mode = mode;
    this.#clearCredential();
    this.testFeedback();
    this.#render();
  }

  #render() {
    const ui = this.#ui;
    const vertex = this.#isVertex;
    const deepSeek = ui.protocol.value === "deepseek";
    const canKeep = this.#hasSavedCredential;
    const saved = vertex ? canKeep : !!this.#savedChat;
    const entering = !saved || this.#mode === "replace";
    ui.protocolHint.hidden = !this.#protocolLocked;
    if (this.#protocolLocked) ui.protocol.setAttribute("aria-describedby", ui.protocolHint.id);
    else ui.protocol.removeAttribute("aria-describedby");
    ui.urlField.hidden = vertex;
    ui.locationField.hidden = !vertex;
    ui.compatibility.hidden = vertex || deepSeek;
    ui.url.placeholder = deepSeek ? "https://api.deepseek.com" : "https://api.example.com/v1";
    ui.keyStatus.hidden = !saved;
    ui.keyCaption.textContent = vertex ? "服务账号 JSON" : "API 密钥";
    const credentialStates: Record<CredentialMode, string> = {
      keep: vertex ? "已配置" : "已配置密钥",
      replace: vertex ? "更换服务账号" : "更换密钥",
      remove: "保存后移除密钥",
    };
    ui.keyState.textContent = credentialStates[this.#mode];
    ui.keyField.hidden = vertex || !entering;
    ui.serviceAccountField.hidden = !vertex || !entering;
    ui.replaceKey.hidden = this.#mode !== "keep";
    ui.removeKey.hidden = deepSeek || vertex || (this.#mode !== "keep" && (canKeep || this.#mode === "remove"));
    ui.undoKey.hidden = this.#mode === "keep" || (!canKeep && this.#mode === "replace");
    ui.keyLabel.textContent = saved && !vertex ? "新的 API 密钥" : "API 密钥";
    ui.key.required = !vertex && (saved || deepSeek) && this.#mode === "replace";
    ui.key.placeholder = saved ? "输入新的 API 密钥" : deepSeek ? "填写 DeepSeek API 密钥" : "可选；留空即不使用密钥";
    ui.testScope.textContent = vertex ? "仅验证服务账号和模型列表，无需填写供应商名称。"
      : "仅验证连接和模型列表，不验证生成及输出长度参数；无需填写供应商名称，不会保存配置。";
    this.#renderCredentialHint();
    this.#enableFields();
  }

  #renderCredentialHint() {
    const ui = this.#ui;
    if (this.#isVertex) {
      ui.keyHint.textContent = this.#mode === "keep" ? "凭据已保存在后端。" : "粘贴平台提供的完整服务账号 JSON，项目 ID 从凭据读取。";
      return;
    }
    const saved = this.#savedChat;
    const changedAddress = this.#mode === "keep" && saved && ui.url.value.trim().replace(/\/+$/, "") !== saved.baseUrl;
    ui.keyHint.textContent = changedAddress ? "API 地址已更改，请更换或移除已保存的密钥。"
      : this.#mode === "remove" ? "保存供应商后移除密钥，当前配置暂不改变。"
      : this.#mode === "keep" ? "密钥已安全保存，不会回显。更换或移除后点击保存才生效。"
      : ui.protocol.value === "deepseek" ? "DeepSeek 需要 API 密钥；密钥仅保存在后端，保存后不会回显。" : "密钥仅保存在后端，保存后不会回显。";
  }

  #enableFields() {
    const ui = this.#ui;
    const vertex = this.#isVertex;
    ui.protocol.disabled = this.#busy || this.#protocolLocked;
    ui.url.disabled = this.#busy || vertex;
    ui.location.disabled = this.#busy || !vertex;
    ui.serviceAccountJson.disabled = this.#busy || !vertex || this.#mode !== "replace";
    ui.key.disabled = this.#busy || vertex || this.#mode !== "replace";
  }
}
