import type { ContextPreview, ContextPreviewInput } from "../api/contracts.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";

interface PreviewSession {
  input: ContextPreviewInput;
  unsaved: boolean;
  draftFeedback?: string;
}

type PreviewSection = ContextPreview["sections"][number];
const previewTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

function unwrap<T>(result: BridgeResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function showFeedback(target: HTMLElement, message = "", warning = false) {
  target.textContent = message;
  target.hidden = !message;
  target.dataset.warning = String(warning);
}

function previewText(content: string): HTMLPreElement {
  const body = document.createElement("pre");
  body.className = "context-preview-text";
  body.textContent = content;
  return body;
}

function previewBlock(id: string, name: string, content: string | undefined, note = ""): HTMLElement {
  const section = document.createElement("section");
  section.className = "context-preview-block";
  const heading = document.createElement("h3");
  heading.id = `context-preview-block-${id}`;
  heading.textContent = name;
  section.setAttribute("aria-labelledby", heading.id);
  section.append(heading);
  if (note) {
    const status = document.createElement("p");
    status.className = "context-preview-feedback";
    showFeedback(status, note, content === undefined);
    section.append(status);
  }
  if (content !== undefined) section.append(previewText(content));
  return section;
}

function ruleNote(section: PreviewSection, scheduled: boolean): string {
  switch (section.status) {
    case "applied": return section.lifetime === "temporary" ? "临时注入，仅用于本次任务。"
      : section.lifetime === "permanent" ? "永久注入，可随会话历史回放。" : "";
    case "disabled": return "当前配置已关闭。";
    case "no-content": return "当前条件下没有可加入的内容。";
    case "target-required": return scheduled ? "选择定时计划后可预览。" : "打开目标普通对话后可预览。";
    case "gap-not-met": return "当前时点未满足按间隔注入的条件。";
  }
}

export class ContextPreviewDialog {
  readonly #bridge: DesktopBridge;
  readonly #dialog = element<HTMLDialogElement>("context-preview-dialog");
  readonly #title = element<HTMLElement>("context-preview-title");
  readonly #rules = element<HTMLElement>("context-preview-rules");
  readonly #planField = element<HTMLElement>("context-preview-plan-field");
  readonly #plan = element<HTMLSelectElement>("context-preview-plan");
  readonly #planFeedback = element<HTMLElement>("context-preview-plan-feedback");
  readonly #pane = element<HTMLElement>("context-preview-pane");
  readonly #feedback = element<HTMLElement>("context-preview-feedback");
  readonly #content = element<HTMLElement>("context-preview-content");
  #session: PreviewSession | undefined;
  #selectedRuleId: string | undefined;
  #generation = 0;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    element("close-context-preview").addEventListener("click", () => this.close());
    this.#dialog.addEventListener("cancel", event => { event.preventDefault(); this.close(); });
    this.#plan.addEventListener("change", () => {
      const session = this.#session;
      if (session) void this.#load(session, this.#plan.value || undefined);
    });
    this.#rules.addEventListener("keydown", event => this.#navigateRules(event));
  }

  open(input: ContextPreviewInput, title: string, unsaved: boolean, draftFeedback?: string): void {
    const session = { input, unsaved, draftFeedback };
    this.#session = session;
    this.#selectedRuleId = undefined;
    const overall = input.itemId === undefined;
    this.#dialog.dataset.mode = overall ? "overall" : "single";
    this.#title.textContent = title;
    this.#rules.hidden = !overall;
    this.#plan.replaceChildren(new Option("请选择定时计划", ""));
    this.#plan.disabled = true;
    showFeedback(this.#planFeedback);
    this.#planField.hidden = input.usage !== "scheduled-task" || !overall;
    if (!this.#dialog.open) this.#dialog.showModal();
    if (!this.#planField.hidden) void this.#loadPlans(session);
    void this.#load(session);
  }

  close(): void {
    if (!this.#session) return;
    this.#session = undefined;
    this.#generation++;
    this.#dialog.close();
    this.#rules.replaceChildren();
    this.#content.replaceChildren();
    this.#plan.replaceChildren();
  }

  async #loadPlans(session: PreviewSession): Promise<void> {
    showFeedback(this.#planFeedback, "正在读取定时计划…");
    try {
      for (let number = 1; ; number++) {
        const page = unwrap(await this.#bridge.scheduledTaskPlans({ page: number, executorKind: "llm" }));
        if (this.#session !== session) return;
        for (const plan of page.items) this.#plan.add(new Option(plan.name, plan.id));
        if (page.page * page.pageSize >= page.total) break;
      }
      this.#plan.disabled = this.#plan.length <= 1;
      showFeedback(this.#planFeedback, this.#plan.disabled ? "暂无 LLM 定时计划。" : "", this.#plan.disabled);
    } catch (error) {
      if (this.#session !== session) return;
      showFeedback(this.#planFeedback, error instanceof Error ? error.message : "无法读取定时计划。", true);
    }
  }

  async #load(session: PreviewSession, scheduledPlanId?: string): Promise<void> {
    const generation = ++this.#generation;
    this.#rules.replaceChildren();
    this.#pane.removeAttribute("aria-labelledby");
    this.#pane.removeAttribute("aria-label");
    this.#pane.removeAttribute("role");
    this.#content.replaceChildren();
    showFeedback(this.#feedback, "正在计算预览…");
    this.#pane.scrollTop = 0;
    try {
      const preview = unwrap(await this.#bridge.contextPreview({ ...session.input, scheduledPlanId }));
      if (generation !== this.#generation) return;
      this.#render(preview, session);
    } catch (error) {
      if (generation !== this.#generation) return;
      showFeedback(this.#feedback, error instanceof Error ? error.message : "无法预览组装规则。", true);
    }
  }

  #navigateRules(event: KeyboardEvent): void {
    const tabs = [...this.#rules.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = tabs.findIndex(tab => tab === event.target);
    if (index < 0) return;
    const offsets: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, Home: -index, End: tabs.length - 1 - index };
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = tabs[(index + offset + tabs.length) % tabs.length];
    next?.focus();
    next?.click();
  }

  #render(preview: ContextPreview, session: PreviewSession): void {
    const { input, unsaved, draftFeedback } = session;
    const scheduled = input.usage === "scheduled-task";
    const notes: string[] = [];
    if (unsaved) notes.push("按未保存的配置预览，保存后生效。");
    if (scheduled && preview.targetLabel) notes.push(`${preview.targetLabel}，按 ${previewTime.format(preview.evaluatedAt)} 试算。`);

    if (input.itemId === undefined) {
      this.#renderOverall(preview, scheduled, notes, draftFeedback);
      return;
    }
    const section = preview.sections.find(part => part.id === input.itemId);
    if (scheduled && section?.status === "target-required" && this.#planField.hidden) {
      this.#planField.hidden = false;
      void this.#loadPlans(session);
    }
    if (section) {
      this.#pane.setAttribute("role", "region");
      this.#pane.setAttribute("aria-label", section.displayName);
    }
    this.#showRule(section, scheduled, notes);
  }

  #renderOverall(preview: ContextPreview, scheduled: boolean, notes: readonly string[], draftFeedback?: string): void {
    const tabs = [undefined, ...preview.sections].map(section => {
      const label = section?.displayName ?? "整体组装";
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "context-preview-tab";
      tab.id = section ? `context-preview-tab-rule-${section.id}` : "context-preview-tab-overall";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-label", label);
      tab.setAttribute("aria-controls", this.#pane.id);
      tab.setAttribute("aria-selected", "false");
      tab.tabIndex = -1;
      tab.textContent = label;
      if (section && section.status !== "applied") {
        tab.disabled = true;
        const reason = document.createElement("span");
        reason.id = `${tab.id}-reason`;
        reason.textContent = ruleNote(section, scheduled);
        tab.setAttribute("aria-describedby", reason.id);
        tab.append(reason);
      }
      tab.addEventListener("click", () => {
        if (tab.getAttribute("aria-selected") === "true") return;
        this.#selectedRuleId = section?.id;
        for (const entry of tabs) {
          entry.setAttribute("aria-selected", String(entry === tab));
          entry.tabIndex = entry === tab ? 0 : -1;
        }
        this.#pane.setAttribute("aria-labelledby", tab.id);
        if (section) this.#showRule(section, scheduled, notes);
        else this.#showAssembly(preview, scheduled, notes, draftFeedback);
      });
      return tab;
    });
    this.#rules.replaceChildren(...tabs);
    this.#pane.setAttribute("role", "tabpanel");
    const selectedIndex = preview.sections.findIndex(section => section.id === this.#selectedRuleId && section.status === "applied");
    tabs[selectedIndex + 1]?.click();
  }

  #showRule(section: PreviewSection | undefined, scheduled: boolean, notes: readonly string[]): void {
    const text = section?.text;
    const reason = section ? ruleNote(section, scheduled) : "";
    this.#showContent(text ? [previewText(text)] : [], [...notes, reason || (text ? "" : "当前没有可预览的内容。")]);
  }

  #showAssembly(preview: ContextPreview, scheduled: boolean, notes: readonly string[], draftFeedback?: string): void {
    const applied = preview.sections.filter(section => section.status === "applied");
    const blocks = applied.map(section => previewBlock(`rule-${section.id}`, section.displayName, section.text, ruleNote(section, scheduled)));
    if (draftFeedback) return this.#showContent(blocks, [...notes, draftFeedback]);
    const toolsAt = applied.findIndex(section => section.kind === "tool");
    const note = preview.userMessage === undefined ? (scheduled ? "请选择定时计划。" : "当前没有输入草稿。") : "";
    blocks.splice(toolsAt < 0 ? blocks.length : toolsAt, 0, previewBlock("user-message", "用户消息", preview.userMessage, note));
    this.#showContent(blocks, notes);
  }

  #showContent(blocks: HTMLElement[], notes: readonly string[]): void {
    showFeedback(this.#feedback, notes.filter(Boolean).join(" "), true);
    this.#content.replaceChildren(...blocks);
    this.#pane.scrollTop = 0;
  }
}
