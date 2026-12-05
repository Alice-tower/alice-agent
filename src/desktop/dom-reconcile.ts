const signatures = new WeakMap<HTMLElement, string>();

export function reuseChild(parent: HTMLElement, key: string, signature: string, create: () => HTMLElement): HTMLElement {
  const previous = Array.from(parent.children).find((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.renderKey === key);
  if (previous && signatures.get(previous) === signature) return previous;
  const child = create();
  child.dataset.renderKey = key;
  signatures.set(child, signature);
  return child;
}

/** Keep unchanged nodes attached so selection, focus and nested scroll positions survive updates. */
export function reconcileChildren(parent: HTMLElement, children: HTMLElement[]) {
  const retained = new Set<Element>(children);
  for (const child of Array.from(parent.children)) if (!retained.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) next = next.nextElementSibling;
    else parent.insertBefore(child, next);
  }
}
