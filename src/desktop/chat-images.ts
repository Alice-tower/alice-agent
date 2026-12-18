import type { ImageInfo } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { button, element } from "./request-ui.ts";

const viewer = element<HTMLDialogElement>("image-viewer");
const full = viewer.querySelector("img")!;
viewer.addEventListener("click", event => {
  if (event.target !== full) closeImage();
});
viewer.addEventListener("close", () => {
  if (!viewer.open) full.removeAttribute("src");
});

export function closeImage() {
  if (viewer.open) viewer.close();
}

function display(image: HTMLImageElement, blob: Blob, failed?: () => void) {
  const url = URL.createObjectURL(blob);
  image.onload = () => URL.revokeObjectURL(url);
  image.onerror = () => { URL.revokeObjectURL(url); failed?.(); };
  image.src = url;
}

export function thumbnail(blob: Blob, label: string) {
  const control = button("", () => {
    display(full, blob);
    full.alt = label;
    viewer.showModal();
  });
  control.className = "image-thumb";
  control.title = label;
  const image = document.createElement("img");
  image.alt = label;
  control.append(image);
  display(image, blob, () => { control.disabled = true; control.textContent = "图片不可用"; });
  return control;
}

// Keep only nearby images decoded. Detached messages cannot receive late responses.
export class ChatImages {
  readonly #observer: IntersectionObserver;
  readonly #pending = new WeakMap<Element, symbol>();

  constructor(bridge: DesktopBridge, root: HTMLElement) {
    this.#observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!(target instanceof HTMLElement) || !target.isConnected) continue;
        const id = target.dataset.imageId;
        if (!id) continue;
        if (!isIntersecting) {
          this.#pending.delete(target);
          target.replaceChildren();
          continue;
        }
        const ticket = Symbol();
        this.#pending.set(target, ticket);
        target.textContent = "加载中…";
        void bridge.readImage(id).then(result => {
          if (!target.isConnected || this.#pending.get(target) !== ticket) return;
          if (!result.ok) {
            target.textContent = "图片不可用";
            target.title = result.error;
            return;
          }
          target.replaceChildren(thumbnail(new Blob([result.value], { type: "image/webp" }), target.dataset.label!));
        });
      }
    }, { root, rootMargin: "300px" });
  }

  reset() { this.#observer.disconnect(); }

  row(images: ImageInfo[]) {
    const row = document.createElement("div");
    row.className = "chat-images";
    for (const [index, image] of images.entries()) {
      const slot = document.createElement("div");
      slot.dataset.imageId = image.id;
      slot.dataset.label = `查看第 ${index + 1} 张图片 · ${image.width} × ${image.height}`;
      row.append(slot);
      this.#observer.observe(slot);
    }
    return row;
  }
}
