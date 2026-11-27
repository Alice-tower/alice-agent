import type { VertexSafetySetting } from "../api/contracts.ts";

const categories = {
  HARM_CATEGORY_HARASSMENT: "骚扰",
  HARM_CATEGORY_HATE_SPEECH: "仇恨言论",
  HARM_CATEGORY_SEXUALLY_EXPLICIT: "露骨色情",
  HARM_CATEGORY_DANGEROUS_CONTENT: "危险内容",
} satisfies Record<VertexSafetySetting["category"], string>;
const thresholds = {
  BLOCK_LOW_AND_ABOVE: "低风险及以上拦截",
  BLOCK_MEDIUM_AND_ABOVE: "中风险及以上拦截",
  BLOCK_ONLY_HIGH: "仅高风险拦截",
  BLOCK_NONE: "不拦截，保留评分（BLOCK_NONE）",
  OFF: "关闭过滤与评分（OFF）",
} satisfies Record<VertexSafetySetting["threshold"], string>;
const methods = {
  PROBABILITY: "仅概率",
  SEVERITY: "概率与严重程度",
} satisfies Record<NonNullable<VertexSafetySetting["method"]>, string>;

function selectField(id: string, text: string, options: Record<string, string>) {
  const field = document.createElement("div");
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = text;
  const select = document.createElement("select");
  select.id = id;
  select.append(new Option("跟随服务", ""));
  for (const [value, caption] of Object.entries(options)) select.append(new Option(caption, value));
  field.append(label, select);
  return { field, select };
}

export function vertexSafetySummary(settings: VertexSafetySetting[] | undefined): string {
  if (!settings?.length) return "";
  const filters = settings.map(({ category, threshold, method }) =>
    categories[category] + " " + thresholds[threshold] + (method ? `（${methods[method]}）` : ""));
  return `内容安全过滤 ${filters.join("、")}`;
}

export class VertexSafetyForm {
  readonly #root: HTMLDetailsElement;
  readonly #rows;

  constructor(root: HTMLDetailsElement) {
    this.#root = root;
    this.#rows = Object.entries(categories).map(([category, caption]) => {
      const row = document.createElement("fieldset");
      row.className = "vertex-safety-row";
      const label = document.createElement("legend");
      label.textContent = caption;
      const fields = document.createElement("div");
      fields.className = "provider-field-row";
      const threshold = selectField(`vertex-safety-threshold-${category}`, "拦截阈值", thresholds);
      const method = selectField(`vertex-safety-method-${category}`, "评分方式", methods);
      threshold.select.addEventListener("change", () => {
        if (!threshold.select.value) method.select.value = "";
        method.select.disabled = threshold.select.disabled || !threshold.select.value;
      });
      fields.append(threshold.field, method.field);
      row.append(label, fields);
      root.append(row);
      return { category, threshold: threshold.select, method: method.select };
    });
  }

  controls(visible: boolean, busy: boolean): void {
    this.#root.hidden = !visible;
    for (const { threshold, method } of this.#rows) {
      threshold.disabled = busy || !visible;
      method.disabled = threshold.disabled || !threshold.value;
    }
  }

  restore(settings: VertexSafetySetting[] = []): void {
    this.#root.open = false;
    for (const { category, threshold, method } of this.#rows) {
      const setting = settings.find(setting => setting.category === category);
      threshold.value = setting?.threshold ?? "";
      method.value = setting?.method ?? "";
    }
  }

  input() {
    const settings = this.#rows.flatMap(({ category, threshold, method }) => threshold.value ? [{
      category, threshold: threshold.value, ...(method.value && { method: method.value }),
    }] : []);
    return settings.length ? { vertexSafetySettings: settings } : {};
  }
}
