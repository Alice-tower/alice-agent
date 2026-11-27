import { DeepSeekModelParametersSchema, ModelPolicyInputSchema, ModelUsageSchema, vertexModelParametersSchema, vertexThinkingEfforts, type ModelSettings as ModelSettingsData, type ModelPolicy, type ModelPolicyInput, type ModelUsage, type ProviderDetails } from "../api/contracts.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";
import { modelParameterSummary } from "./model-parameters.ts";
import { ProviderForm, VERTEX_PROVIDER_LABEL } from "./provider-form.ts";
import { VertexSafetyForm } from "./vertex-safety-form.ts";

const usageNames: Record<ModelUsage, string> = { default: "主策略", chat: "普通会话", title: "标题生成" };

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing model settings element: ${id}`);
  return found as T;
}
async function unwrap<T>(result: Promise<BridgeResult<T>>): Promise<T> {
  const value = await result;
  if (!value.ok) throw new Error(value.error);
  return value.value;
}

/** Transient editor state only. The backend owns configurations and credentials. */
export class ModelSettings {
  readonly #ui = {
    root: element<HTMLElement>("settings-models"), list: element<HTMLElement>("provider-list"),
    add: element<HTMLButtonElement>("add-provider"),
    tabs: element<HTMLElement>("model-tabs"), usages: element<HTMLElement>("model-usages"),
    policyList: element<HTMLElement>("policy-list"), policyForm: element<HTMLFormElement>("policy-form"),
    policyTitle: element<HTMLElement>("policy-form-title"), policyName: element<HTMLInputElement>("policy-name"),
    policyProvider: element<HTMLSelectElement>("policy-provider"), policyModel: element<HTMLSelectElement>("policy-model"),
    policyModelSection: element<HTMLElement>("policy-model-section"), policyConfiguration: element<HTMLElement>("policy-configuration"),
    policyHint: element<HTMLElement>("policy-model-hint"), maxTokens: element<HTMLInputElement>("policy-max-tokens"),
    thinkingEnabled: element<HTMLSelectElement>("policy-thinking-enabled"), reasoningEffort: element<HTMLSelectElement>("policy-reasoning-effort"),
    includeThoughts: element<HTMLSelectElement>("policy-include-thoughts"), includeThoughtsField: element<HTMLElement>("policy-include-thoughts-field"),
    thinkingBudget: element<HTMLInputElement>("policy-thinking-budget"), verbosity: element<HTMLSelectElement>("policy-verbosity"),
    thinkingEnabledField: element<HTMLElement>("policy-thinking-enabled-field"), budgetField: element<HTMLElement>("policy-thinking-budget-field"),
    verbosityField: element<HTMLElement>("policy-verbosity-field"),
    parametersHint: element<HTMLElement>("policy-parameters-hint"), thinkingHint: element<HTMLElement>("policy-thinking-hint"),
    addPolicy: element<HTMLButtonElement>("add-policy"), cancelPolicy: element<HTMLButtonElement>("cancel-policy"),
    savePolicy: element<HTMLButtonElement>("save-policy"), refreshModels: element<HTMLButtonElement>("refresh-policy-models"),
    feedback: element<HTMLElement>("model-feedback"),
    deleteConfirmation: element<HTMLElement>("model-delete-confirmation"),
    deleteTitle: element<HTMLElement>("model-delete-title"),
    confirmDelete: element<HTMLButtonElement>("confirm-model-delete"), cancelDelete: element<HTMLButtonElement>("cancel-model-delete"),
  };
  readonly #providerForm = new ProviderForm();
  readonly #vertexSafetyForm = new VertexSafetyForm(element<HTMLDetailsElement>("policy-vertex-safety"));
  readonly #bridge: DesktopBridge;
  readonly #onChanged: () => Promise<void>;
  readonly #onBusyChanged: () => void;
  #state: ModelSettingsData = { providers: [], policies: [], usages: [] };
  readonly #usageDrafts = new Map<ModelUsage, string | null>();
  #policyEditing: ModelPolicy | undefined;
  #deleting: { type: "provider" | "policy"; id: string } | undefined;
  #generation = 0;
  #testing = false;
  busy = false;
  constructor(bridge: DesktopBridge, onChanged: () => Promise<void>, onBusyChanged: () => void) {
    this.#bridge = bridge; this.#onChanged = onChanged; this.#onBusyChanged = onBusyChanged;
    const ui = this.#ui;
    const providerForm = this.#providerForm;
    ui.add.addEventListener("click", () => this.#edit());
    providerForm.cancel.addEventListener("click", () => this.discardDraft());
    ui.cancelDelete.addEventListener("click", () => { ui.deleteConfirmation.hidden = true; this.#deleting = undefined; });
    providerForm.form.addEventListener("submit", event => {
      event.preventDefault();
      void this.#perform(async current => {
        const provider = await unwrap(bridge.saveProvider(providerForm.input(), providerForm.editingId));
        if (!current()) return;
        this.#state.providers = [...this.#state.providers.filter(item => item.id !== provider.id), provider];
        this.discardDraft();
        await this.#afterCommit(current, "供应商已保存。");
      });
    });
    providerForm.test.addEventListener("click", () => {
      void this.#perform(async current => {
        const models = await unwrap(bridge.testProvider(providerForm.testInput(), providerForm.editingId));
        if (!current()) return;
        providerForm.testFeedback(models.length ? `连接成功，获取到 ${models.length} 个模型。本次测试未保存配置。`
          : "连接成功，但未返回可用模型，请在供应商服务中检查模型是否可用。本次测试未保存配置。");
      }, true);
    });
    ui.confirmDelete.addEventListener("click", () => {
      const deleting = this.#deleting;
      if (!deleting) return;
      void this.#perform(async current => {
        await unwrap(deleting.type === "provider" ? bridge.deleteProvider(deleting.id) : bridge.deletePolicy(deleting.id));
        if (!current()) return;
        if (deleting.type === "provider") this.#state.providers = this.#state.providers.filter(item => item.id !== deleting.id);
        else this.#state.policies = this.#state.policies.filter(item => item.id !== deleting.id);
        this.discardDraft();
        await this.#afterCommit(current, "配置已删除。");
      });
    });
    ui.addPolicy.addEventListener("click", () => this.#editPolicy());
    ui.cancelPolicy.addEventListener("click", () => this.discardDraft());
    ui.refreshModels.addEventListener("click", () => { void this.#discoverModels(ui.policyModel.value); });
    ui.policyProvider.addEventListener("change", () => {
      ui.maxTokens.value = "";
      ui.thinkingEnabled.value = ui.reasoningEffort.value = ui.thinkingBudget.value = ui.verbosity.value = "";
      ui.includeThoughts.value = "";
      this.#vertexSafetyForm.restore();
      void this.#discoverModels();
    });
    ui.policyModel.addEventListener("change", () => { this.#feedback(); this.#controls(); });
    ui.policyForm.addEventListener("submit", event => {
      event.preventDefault();
      void this.#perform(async current => {
        const policy = await unwrap(bridge.savePolicy(this.#policyInput(), this.#policyEditing?.id));
        if (!current()) return;
        this.#state.policies = [...this.#state.policies.filter(item => item.id !== policy.id), policy];
        this.discardDraft(); await this.#afterCommit(current, "模型策略已保存，功能使用配置保持不变。");
      });
    });
    const tabs = [...ui.tabs.querySelectorAll<HTMLButtonElement>("button[data-pane]")];
    for (const [index, button] of tabs.entries()) {
      button.addEventListener("click", () => { if (!this.busy) { this.discardDraft(); this.#feedback(); this.#selectPane(button.dataset.pane ?? "providers"); } });
      button.addEventListener("keydown", event => {
        if (this.busy) return;
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
        if (next !== undefined) { event.preventDefault(); tabs[next]?.click(); tabs[next]?.focus(); }
      });
    }
  }
  async load(): Promise<void> { await this.#perform(current => this.#reload(current)); }
  async #reload(current: () => boolean) {
    await this.#refreshState(current);
    if (current()) await this.#onChanged();
  }
  async #refreshState(current: () => boolean) {
    const state = await unwrap(this.#bridge.modelSettings());
    if (!current()) return;
    this.#state = state; this.#render();
    this.#ui.root.closest<HTMLElement>(".settings-content")?.scrollTo(0, 0);
  }
  async #afterCommit(current: () => boolean, message: string) {
    // The write is committed. A later read failure must not turn it into a failed save.
    this.#render();
    const failures: string[] = [];
    try { await this.#refreshState(current); }
    catch (error) { failures.push(error instanceof Error ? error.message : "无法刷新模型配置"); }
    if (!current()) return;
    try { await this.#onChanged(); }
    catch (error) { failures.push(error instanceof Error ? error.message : "无法刷新对话配置"); }
    if (!current()) return;
    this.#feedback(failures.length ? `${message}刷新失败：${failures.join("；")}。请重新打开设置刷新，无需重复提交。` : message, failures.length > 0);
  }
  reset(): void {
    this.#generation++; this.busy = false; this.#testing = false;
    this.#state = { providers: [], policies: [], usages: [] };
    this.discardDraft(); this.#ui.list.replaceChildren(); this.#ui.policyList.replaceChildren(); this.#feedback(); this.#controls();
    this.#ui.policyProvider.replaceChildren(); this.#ui.policyModel.replaceChildren();
    this.#selectPane("providers");
  }
  discardDraft(): void {
    this.#usageDrafts.clear();
    this.#policyEditing = undefined; this.#deleting = undefined;
    this.#providerForm.discard();
    this.#ui.policyForm.reset();
    this.#vertexSafetyForm.restore();
    this.#ui.policyForm.hidden = true; this.#ui.deleteConfirmation.hidden = true;
    this.#renderUsages();
  }
  #feedback(message = "", error = false) {
    this.#ui.feedback.textContent = message; this.#ui.feedback.hidden = !message;
    this.#ui.feedback.dataset.error = String(error);
    if (message && error) this.#ui.feedback.scrollIntoView({ block: "nearest" });
  }
  #edit(provider?: ProviderDetails) {
    if (this.busy) return;
    this.discardDraft(); this.#feedback();
    const protocolLocked = this.#state.policies.some(policy => policy.providerId === provider?.id);
    this.#providerForm.edit(provider, protocolLocked);
    this.#controls();
  }
  #render() {
    const ui = this.#ui;
    ui.list.replaceChildren();
    if (!this.#state.providers.length) {
      const empty = document.createElement("p"); empty.className = "provider-empty";
      empty.textContent = "还没有供应商。添加一个模型服务，即可开始使用模型。";
      ui.list.append(empty);
    }
    for (const provider of this.#state.providers) {
      const card = document.createElement("article"); card.className = "provider-item";
      const content = document.createElement("div");
      const heading = document.createElement("h3"); heading.textContent = provider.name;
      const address = document.createElement("p");
      address.textContent = provider.protocol === "google-vertex" ? `${provider.projectId} · ${provider.location}` : provider.baseUrl;
      const credential = provider.protocol === "google-vertex" ? `${VERTEX_PROVIDER_LABEL} · 已配置凭据`
        : `${provider.protocol === "deepseek" ? "DeepSeek" : "OpenAI 兼容 API"} · ${provider.hasApiKey ? "已设置密钥" : "无需密钥"}`;
      const meta = document.createElement("small");
      meta.textContent = `${credential} · ${this.#state.policies.filter(policy => policy.providerId === provider.id).length} 个策略引用`;
      content.append(heading, address, meta);
      const actions = document.createElement("div"); actions.className = "provider-item-actions";
      const edit = document.createElement("button"); edit.type = "button"; edit.className = "settings-secondary"; edit.textContent = "编辑"; edit.setAttribute("aria-label", `编辑 ${provider.name}`);
      edit.addEventListener("click", () => this.#edit(provider));
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "settings-secondary"; remove.textContent = "删除"; remove.setAttribute("aria-label", `删除 ${provider.name}`);
      remove.addEventListener("click", () => {
        if (this.busy) return;
        this.discardDraft(); this.#feedback(); this.#deleting = { type: "provider", id: provider.id };
        ui.deleteTitle.textContent = `删除“${provider.name}”？`; ui.deleteConfirmation.hidden = false;
        ui.confirmDelete.focus();
      });
      actions.append(edit, remove); card.append(content, actions); ui.list.append(card);
    }
    this.#renderPolicies(); this.#renderUsages(); this.#controls();
  }
  #selectPane(pane: string) {
    for (const button of this.#ui.tabs.querySelectorAll<HTMLButtonElement>("button[data-pane]")) {
      const active = button.dataset.pane === pane;
      button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1;
      element<HTMLElement>(button.getAttribute("aria-controls") ?? "").hidden = !active;
    }
    this.#ui.root.closest<HTMLElement>(".settings-content")?.scrollTo(0, 0);
  }
  #policyInput(): ModelPolicyInput {
    const ui = this.#ui;
    const protocol = this.#state.providers.find(provider => provider.id === ui.policyProvider.value)?.protocol;
    const parsed = ModelPolicyInputSchema.safeParse({ name: ui.policyName.value, providerId: ui.policyProvider.value, model: ui.policyModel.value, parameters: {
      ...(ui.maxTokens.value === "" ? {} : { maxOutputTokens: Number(ui.maxTokens.value) }),
      ...(ui.reasoningEffort.value === "" ? {} : { reasoningEffort: ui.reasoningEffort.value }),
      ...(protocol === "google-vertex" ? {
        ...(ui.includeThoughts.value === "" ? {} : { includeThoughts: ui.includeThoughts.value === "true" }),
        ...this.#vertexSafetyForm.input(),
      } : {
        ...(ui.thinkingEnabled.value === "" ? {} : { thinkingEnabled: ui.thinkingEnabled.value === "true" }),
        ...(ui.thinkingBudget.value === "" ? {} : { thinkingBudgetTokens: Number(ui.thinkingBudget.value) }),
        ...(ui.verbosity.value === "" ? {} : { verbosity: ui.verbosity.value }),
      }),
    } });
    if (!parsed.success) throw new Error(parsed.error.issues.find(issue => issue.code === "custom")?.message ?? "请填写策略名称，选择供应商和模型，并检查参数范围。");
    const protocolParameters = protocol === "deepseek" ? DeepSeekModelParametersSchema
      : protocol === "google-vertex" ? vertexModelParametersSchema(parsed.data.model) : undefined;
    if (protocolParameters) {
      const parameters = protocolParameters.safeParse(parsed.data.parameters);
      if (!parameters.success) throw new Error(parameters.error.issues[0]?.message ?? "请检查模型参数。");
    }
    return parsed.data;
  }
  #editPolicy(policy?: ModelPolicy) {
    if (this.busy) return;
    this.discardDraft(); this.#feedback(); this.#policyEditing = policy;
    const ui = this.#ui;
    ui.policyTitle.textContent = policy ? "编辑模型策略" : "添加模型策略";
    ui.policyName.value = policy?.name ?? "";
    ui.policyProvider.replaceChildren();
    const empty = document.createElement("option"); empty.value = ""; empty.textContent = "请选择供应商"; ui.policyProvider.append(empty);
    for (const provider of this.#state.providers) {
      const option = document.createElement("option"); option.value = provider.id; option.textContent = provider.name; ui.policyProvider.append(option);
    }
    ui.policyProvider.value = policy?.providerId ?? "";
    ui.maxTokens.value = policy?.parameters.maxOutputTokens?.toString() ?? "";
    ui.thinkingEnabled.value = policy?.parameters.thinkingEnabled?.toString() ?? "";
    ui.reasoningEffort.value = policy?.parameters.reasoningEffort ?? "";
    ui.includeThoughts.value = policy?.parameters.includeThoughts?.toString() ?? "";
    ui.thinkingBudget.value = policy?.parameters.thinkingBudgetTokens?.toString() ?? "";
    ui.verbosity.value = policy?.parameters.verbosity ?? "";
    this.#vertexSafetyForm.restore(policy?.parameters.vertexSafetySettings);
    this.#modelOptions([]); ui.policyForm.hidden = false; this.#controls(); ui.policyProvider.focus();
    if (policy) void this.#discoverModels(policy.model);
  }
  #modelOptions(models: { id: string; name: string }[], preferred = "") {
    const ui = this.#ui;
    ui.policyModel.replaceChildren();
    const empty = document.createElement("option"); empty.value = ""; empty.textContent = "请选择模型"; ui.policyModel.append(empty);
    for (const model of models) {
      const option = document.createElement("option"); option.value = model.id; option.textContent = model.name; ui.policyModel.append(option);
    }
    if (models.some(model => model.id === preferred)) ui.policyModel.value = preferred;
    ui.policyHint.textContent = models.length ? `已获取 ${models.length} 个模型。请选择本策略使用的模型。`
      : ui.policyProvider.value ? "供应商未返回可用模型，可刷新列表重试。" : "先选择供应商，自动获取可用模型。";
  }
  async #discoverModels(preferred = "") {
    const id = this.#ui.policyProvider.value;
    this.#modelOptions([]);
    if (!id) { this.#controls(); return; }
    this.#ui.policyHint.textContent = "正在获取模型列表…";
    await this.#perform(async current => {
      let models: { id: string; name: string }[];
      try { models = await unwrap(this.#bridge.models(id)); }
      catch (error) {
        if (current()) this.#ui.policyHint.textContent = "模型列表获取失败，请点击“刷新列表”重试。";
        throw error;
      }
      if (!current()) return;
      this.#modelOptions(models, preferred);
      if (!models.length) this.#feedback("供应商没有返回可用模型，请先在供应商服务中准备模型。", true);
      else if (preferred && !models.some(model => model.id === preferred)) this.#feedback("原模型已不在供应商列表中，请重新选择。", true);
    });
  }
  #renderPolicies() {
    const ui = this.#ui; ui.policyList.replaceChildren();
    if (!this.#state.policies.length) {
      const empty = document.createElement("p"); empty.className = "provider-empty"; empty.textContent = this.#state.providers.length ? "还没有模型策略。选择供应商和模型，为它保存一套参数。" : "先添加供应商，再创建模型策略。"; ui.policyList.append(empty);
    }
    for (const policy of this.#state.policies) {
      const card = document.createElement("article"); card.className = "provider-item";
      const content = document.createElement("div"); const heading = document.createElement("h3"); heading.textContent = policy.name;
      const model = document.createElement("p"); model.textContent = `${this.#state.providers.find(provider => provider.id === policy.providerId)?.name ?? ""} · ${policy.model}`;
      const uses = this.#state.usages.filter(usage => usage.primaryPolicyId === policy.id).map(usage => usageNames[usage.usage]);
      const meta = document.createElement("small"); meta.textContent = uses.length ? `用于：${uses.join("、")}` : "尚未分配给功能";
      const params = document.createElement("p"); params.textContent = modelParameterSummary(policy.parameters);
      content.append(heading, model, params, meta);
      const actions = document.createElement("div"); actions.className = "provider-item-actions";
      const edit = document.createElement("button"); edit.type = "button"; edit.className = "settings-secondary"; edit.textContent = "编辑"; edit.setAttribute("aria-label", `编辑策略 ${policy.name}`); edit.addEventListener("click", () => this.#editPolicy(policy));
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "settings-secondary"; remove.textContent = "删除"; remove.setAttribute("aria-label", `删除策略 ${policy.name}`); remove.addEventListener("click", () => {
        if (this.busy) return;
        this.discardDraft(); this.#feedback(); this.#deleting = { type: "policy", id: policy.id };
        ui.deleteTitle.textContent = `删除策略“${policy.name}”？`; ui.deleteConfirmation.hidden = false; ui.confirmDelete.focus();
      });
      actions.append(edit, remove); card.append(content, actions); ui.policyList.append(card);
    }
  }
  #renderUsages() {
    const ui = this.#ui; ui.usages.replaceChildren();
    const mainId = this.#state.usages.find(item => item.usage === "default")?.primaryPolicyId;
    const mainPolicy = this.#state.policies.find(policy => policy.id === mainId);
    for (const usage of ModelUsageSchema.options) {
      const isMain = usage === "default";
      const form = document.createElement("form"); form.className = `settings-card provider-form usage-card${isMain ? " usage-main" : ""}`;
      const header = document.createElement("div"); header.className = "usage-header";
      const title = document.createElement("div"); title.className = "usage-title";
      const heading = document.createElement("h3"); heading.textContent = usageNames[usage]; title.append(heading);
      if (usage === "title") {
        const pending = document.createElement("span"); pending.className = "usage-pending"; pending.textContent = "功能待接入";
        pending.title = "可以提前保存策略，当前仍使用消息摘要作为会话标题。"; title.append(pending);
      }
      const save = document.createElement("button"); save.type = "submit"; save.className = "settings-primary"; save.textContent = "保存"; save.dataset.testid = `save-usage-${usage}`;
      save.setAttribute("aria-label", `保存${heading.textContent}配置`); header.append(title, save);
      const selectors = document.createElement("div"); selectors.className = "usage-selectors";
      const primary = document.createElement("div"); primary.className = "usage-field";
      const label = document.createElement("label"); label.htmlFor = `usage-${usage}`; label.textContent = "首选策略";
      const select = document.createElement("select"); select.id = label.htmlFor; select.dataset.testid = `usage-${usage}`;
      const empty = document.createElement("option"); empty.value = "";
      empty.textContent = isMain ? "未设置主策略" : mainPolicy ? `继承主策略 · ${mainPolicy.name}` : "继承主策略（未设置）";
      select.append(empty);
      for (const policy of this.#state.policies) {
        const option = document.createElement("option"); option.value = policy.id; option.textContent = `${policy.name} · ${policy.model}`; select.append(option);
      }
      const saved = this.#state.usages.find(item => item.usage === usage)?.primaryPolicyId ?? null;
      select.value = (this.#usageDrafts.has(usage) ? this.#usageDrafts.get(usage) : saved) ?? "";
      select.addEventListener("change", () => {
        const value = select.value || null;
        if (value === saved) this.#usageDrafts.delete(usage);
        else this.#usageDrafts.set(usage, value);
      });
      primary.append(label, select);
      const fallback = document.createElement("div"); fallback.className = "usage-field usage-fallback";
      const fallbackHeading = document.createElement("div"); fallbackHeading.className = "usage-field-heading";
      const fallbackLabel = document.createElement("label"); fallbackLabel.htmlFor = `fallback-${usage}`; fallbackLabel.textContent = "备用策略";
      const badge = document.createElement("span"); badge.className = "planned-badge"; badge.textContent = "后续开发";
      fallbackHeading.append(fallbackLabel, badge);
      const disabled = document.createElement("select"); disabled.id = fallbackLabel.htmlFor; disabled.disabled = true; disabled.dataset.fallback = "true";
      const placeholder = document.createElement("option"); placeholder.textContent = "尚未启用"; disabled.append(placeholder);
      fallback.append(fallbackHeading, disabled); selectors.append(primary, fallback);
      form.append(header, selectors);
      if (isMain) {
        const hint = document.createElement("p"); hint.className = "field-hint"; hint.textContent = "常驻对话和未单独指定策略的功能使用主策略。"; form.append(hint);
      }
      form.addEventListener("submit", event => {
        event.preventDefault(); void this.#perform(async current => {
          const input = { primaryPolicyId: select.value || null };
          await unwrap(this.#bridge.setUsage(usage, input));
          if (!current()) return;
          this.#state.usages = [...this.#state.usages.filter(item => item.usage !== usage), { usage, ...input }];
          this.#usageDrafts.delete(usage);
          await this.#afterCommit(current, "功能使用配置已保存，仅影响后续任务。");
        });
      });
      ui.usages.append(form);
    }
  }
  #controls() {
    for (const control of this.#ui.root.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>("input,button,textarea,select")) control.disabled = this.busy;
    const hasModel = !!this.#ui.policyProvider.value && !!this.#ui.policyModel.value;
    const protocol = this.#state.providers.find(provider => provider.id === this.#ui.policyProvider.value)?.protocol;
    const deepSeek = protocol === "deepseek";
    const vertex = protocol === "google-vertex";
    this.#ui.policyModelSection.hidden = !this.#ui.policyProvider.value;
    this.#ui.policyConfiguration.hidden = !hasModel;
    for (const control of this.#ui.policyConfiguration.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select")) control.disabled = this.busy || !hasModel;
    this.#ui.thinkingEnabledField.hidden = this.#ui.thinkingHint.hidden = vertex;
    this.#ui.thinkingEnabled.disabled = this.busy || !hasModel || vertex;
    this.#ui.includeThoughtsField.hidden = !vertex;
    this.#ui.includeThoughts.disabled = this.busy || !hasModel || !vertex;
    this.#vertexSafetyForm.controls(vertex && hasModel, this.busy);
    this.#ui.budgetField.hidden = this.#ui.verbosityField.hidden = deepSeek || vertex;
    this.#ui.thinkingBudget.disabled = this.#ui.verbosity.disabled = this.busy || !hasModel || deepSeek || vertex;
    const efforts = deepSeek ? ["low", "high", "max"]
      : vertex ? vertexThinkingEfforts(this.#ui.policyModel.value) : undefined;
    for (const option of this.#ui.reasoningEffort.options) {
      if (!option.value) option.textContent = vertex ? "跟随模型" : "未指定";
      option.hidden = option.disabled = !!option.value && efforts?.every(effort => effort !== option.value) === true;
    }
    if (vertex && hasModel && this.#ui.reasoningEffort.selectedOptions[0]?.disabled) this.#ui.reasoningEffort.value = "";
    this.#ui.parametersHint.textContent = deepSeek ? "DeepSeek 参数；留空跟随服务默认值，填写后才发送。"
      : vertex ? "生成参数留空时使用 Gemini 默认值。"
      : "当前 OpenAI 兼容接口的模型均显示以下参数；留空使用服务默认值，填写后才发送。";
    this.#ui.thinkingHint.textContent = deepSeek ? "通过 thinking.type 开关思考；开启但未指定强度时跟随服务默认值。关闭思考时请将强度留空。"
      : "通过 reasoning_effort 控制思考；开启但未指定强度时使用 medium，关闭时发送 none。关闭思考时，请将强度和预算留空。可用档位由模型决定。";
    this.#ui.savePolicy.hidden = !hasModel;
    this.#ui.savePolicy.disabled = this.busy || !hasModel;
    this.#providerForm.controls(this.busy, this.#testing);
    this.#ui.savePolicy.textContent = this.busy && !this.#testing ? "处理中…" : "保存策略";
    this.#ui.refreshModels.disabled = this.busy || !this.#ui.policyProvider.value;
    this.#ui.policyModel.disabled = this.busy || this.#ui.policyModel.options.length <= 1;
    this.#ui.addPolicy.disabled = this.busy || !this.#state.providers.length;
    for (const select of this.#ui.usages.querySelectorAll<HTMLSelectElement>("select[data-fallback]")) select.disabled = true;
    this.#onBusyChanged();
  }
  async #perform(action: (current: () => boolean) => Promise<void>, testing = false) {
    if (this.busy) return;
    const generation = this.#generation;
    const current = () => generation === this.#generation;
    this.busy = true; this.#testing = testing; this.#feedback(); this.#controls();
    if (testing) this.#providerForm.testFeedback("正在获取模型列表，供应商响应最多等待 10 秒。");
    try { await action(current); }
    catch (error) {
      if (current()) {
        const message = error instanceof Error ? error.message : "无法完成模型配置操作。";
        if (testing) this.#providerForm.testFeedback(`连接测试失败：${message}`, true);
        else this.#feedback(message, true);
      }
    }
    finally { if (current()) { this.busy = false; this.#testing = false; this.#controls(); } }
  }
}
