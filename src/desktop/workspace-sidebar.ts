const paneNames = ["context", "request-records", "scheduled-tasks"] as const;
type SidebarPane = typeof paneNames[number];

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

export class WorkspaceSidebar {
  readonly #panel = element("workspace-sidebar");
  readonly #toggle = element<HTMLButtonElement>("toggle-workspace-sidebar");
  readonly #tools = paneNames.map(name => ({
    name,
    button: element<HTMLButtonElement>(`open-${name}`),
    pane: element(`${name}-pane`),
  }));
  readonly #onChange: (pane: SidebarPane | undefined) => void;
  #lastPane: SidebarPane = "context";

  constructor(onChange: (pane: SidebarPane | undefined) => void) {
    this.#onChange = onChange;
    this.#toggle.addEventListener("click", () => this.#show(this.#panel.hidden ? this.#lastPane : undefined));
    for (const { name, button } of this.#tools) {
      button.addEventListener("click", () => this.#show(button.getAttribute("aria-expanded") === "true" ? undefined : name));
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || this.#panel.hidden) return;
      event.preventDefault();
      this.#show(undefined);
      element<HTMLButtonElement>(`open-${this.#lastPane}`).focus();
    };
    element("workspace-tools").addEventListener("keydown", closeOnEscape);
    this.#panel.addEventListener("keydown", closeOnEscape);
  }

  reset(): void {
    this.#lastPane = "context";
    this.#show(undefined);
  }

  #show(active: SidebarPane | undefined): void {
    if (active) this.#lastPane = active;
    const open = active !== undefined;
    this.#panel.hidden = !open;
    this.#toggle.setAttribute("aria-expanded", String(open));
    this.#toggle.setAttribute("aria-label", open ? "收起侧栏" : "展开侧栏");
    for (const { name, button, pane } of this.#tools) {
      const visible = name === active;
      button.setAttribute("aria-expanded", String(visible));
      pane.hidden = !visible;
    }
    this.#onChange(active);
  }
}
