export function selectDetailTab(tabs: Iterable<HTMLButtonElement>, selected: HTMLButtonElement, pane: HTMLElement): void {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  pane.setAttribute("aria-labelledby", selected.id);
}

export function navigateDetailTabs(event: KeyboardEvent): void {
  if (!(event.currentTarget instanceof HTMLElement)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)'));
  const index = tabs.findIndex(tab => tab === event.target);
  if (index < 0) return;
  const vertical = event.currentTarget.getAttribute("aria-orientation") === "vertical";
  const offsets: Record<string, number> = {
    [vertical ? "ArrowUp" : "ArrowLeft"]: -1, [vertical ? "ArrowDown" : "ArrowRight"]: 1,
    Home: -index, End: tabs.length - 1 - index,
  };
  const offset = offsets[event.key];
  if (typeof offset !== "number") return;
  event.preventDefault();
  const next = tabs[(index + offset + tabs.length) % tabs.length];
  next?.focus();
  next?.click();
}
