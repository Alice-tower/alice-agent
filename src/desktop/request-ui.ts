import type { DesktopBridge } from "./bridge.ts";

export function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

export function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function dateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
}

export function button(label: string, onClick: () => void) {
  const control = textElement("button", label);
  control.type = "button";
  control.addEventListener("click", onClick);
  return control;
}

export function copyButton(bridge: DesktopBridge, label: string, text: string) {
  const copy = button(label, async () => {
    copy.disabled = true;
    try {
      const result = await bridge.copyText(text);
      copy.textContent = result.ok ? "已复制" : "复制失败";
      copy.title = result.ok ? "" : result.error;
    } catch {
      copy.textContent = "复制失败";
    } finally {
      copy.disabled = false;
      window.setTimeout(() => { copy.textContent = label; copy.title = ""; }, 1600);
    }
  });
  copy.className = "request-copy";
  copy.setAttribute("aria-live", "polite");
  return copy;
}
