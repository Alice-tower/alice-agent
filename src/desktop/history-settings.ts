import type { HistoryImageCounts, HistorySettings } from "../api/contracts.ts";

type Policy = HistorySettings["userImages"];

export function historyCounts(counts: HistoryImageCounts) {
  const unavailable = counts.missing ? `（含 ${counts.missing} 张不可用）` : "";
  return `完整图片 ${counts.full} 张 · 文字占位 ${counts.placeholders} 张${unavailable}`;
}

export function historyPolicy(policy: Policy) {
  return policy === "all" ? "全部保留" : policy === "placeholder" ? "仅文字占位" : `最近 ${policy} 次任务`;
}

function policyControl(name: string, value: Policy) {
  const row = document.createElement("div");
  row.className = "history-policy";
  const label = document.createElement("span");
  label.textContent = name;
  const mode = document.createElement("select");
  mode.setAttribute("aria-label", name);
  mode.add(new Option("全部保留", "all"));
  mode.add(new Option("最近 N 次", "recent"));
  mode.add(new Option("仅文字占位", "placeholder"));
  mode.value = typeof value === "number" ? "recent" : value;
  const number = document.createElement("input");
  number.type = "number";
  number.min = "1";
  number.max = String(Number.MAX_SAFE_INTEGER);
  number.required = true;
  number.value = typeof value === "number" ? String(value) : "1";
  number.setAttribute("aria-label", name + "保留任务数");
  const sync = () => { number.hidden = number.disabled = mode.value !== "recent"; };
  sync();
  mode.addEventListener("change", sync);
  row.append(label, mode, number);
  return { row, read: (): Policy => mode.value === "recent"
    ? (Number.isSafeInteger(number.valueAsNumber) && number.valueAsNumber > 0 ? number.valueAsNumber : value)
    : mode.value === "all" ? "all" : "placeholder" };
}

export function historyControls(toggle: HTMLInputElement, settings: HistorySettings) {
  const group = document.createElement("fieldset");
  group.className = "history-policies";
  const user = policyControl("用户图片", settings.userImages);
  const tool = policyControl("工具图片", settings.toolImages);
  const hint = document.createElement("p");
  hint.textContent = "按已完成任务计数，含无图任务。";
  group.append(user.row, tool.row, hint);
  group.disabled = !toggle.checked;
  toggle.addEventListener("change", () => { group.disabled = !toggle.checked; });
  return { group, read: () => ({ enabled: toggle.checked, userImages: user.read(), toolImages: tool.read() }) };
}
