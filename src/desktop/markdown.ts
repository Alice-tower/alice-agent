import { Marked, Renderer, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { decodeHTMLStrict } from "entities";
import type { DesktopBridge } from "./bridge.ts";
import { externalUrl } from "./external-url.ts";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

class MarkdownRenderer extends Renderer {
  #linkDepth = 0;

  override html({ text }: Tokens.HTML | Tokens.Tag): string { return escapeHtml(text); }

  override link({ href, title, tokens, autolink }: Tokens.Link): string {
    this.#linkDepth++;
    try {
      const label = this.parser.parseInline(tokens);
      // Markdown autolinks keep character references literal.
      const url = externalUrl(autolink ? href : decodeHTMLStrict(href));
      return url ? `<a href="${escapeHtml(url)}" title="${escapeHtml(title ? decodeHTMLStrict(title) : url)}">${label}</a>` : label;
    } finally { this.#linkDepth--; }
  }

  override image({ href, text }: Tokens.Image): string {
    const label = `图片：${escapeHtml(decodeHTMLStrict(text || href))}`;
    if (this.#linkDepth > 0) return label;
    const url = externalUrl(decodeHTMLStrict(href));
    return url ? `<a href="${escapeHtml(url)}" title="${escapeHtml(url)}">${label}</a>` : label;
  }

  override checkbox({ checked }: Tokens.Checkbox): string { return checked ? "☑ " : "☐ "; }
}

// Install the instance directly; Marked's extension merging skips prototype methods.
const markdown = new Marked().setOptions({ gfm: true, breaks: true, renderer: new MarkdownRenderer() });

/** Render model text without allowing model-provided HTML, images or desktop actions. */
export function renderMarkdown(text: string, bridge: Pick<DesktopBridge, "copyText" | "openExternal">): HTMLDivElement {
  const body = document.createElement("div");
  body.className = "markdown-body";
  body.append(DOMPurify.sanitize(markdown.parse(text, { async: false }), {
    ALLOWED_TAGS: ["p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "strong", "em", "del", "hr", "pre", "code", "a", "table", "thead", "tbody", "tr", "th", "td"],
    ALLOWED_ATTR: ["href", "title", "class", "start", "align"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  }));

  for (const table of body.querySelectorAll("table")) {
    const scroll = document.createElement("div");
    scroll.className = "markdown-table";
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "表格，可横向滚动");
    table.replaceWith(scroll); scroll.append(table);
  }
  for (const pre of body.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;
    const block = document.createElement("div"); block.className = "markdown-code";
    const toolbar = document.createElement("div"); toolbar.className = "markdown-code-toolbar";
    const language = document.createElement("span");
    language.textContent = Array.from(code.classList).find(name => name.startsWith("language-"))?.slice(9) || "代码";
    const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "复制代码";
    copy.setAttribute("aria-live", "polite");
    copy.addEventListener("click", async () => {
      copy.disabled = true;
      try {
        const result = await bridge.copyText(code.textContent ?? "");
        copy.textContent = result.ok ? "已复制" : "复制失败，点击重试";
      } catch {
        copy.textContent = "复制失败，点击重试";
      } finally { copy.disabled = false; }
    });
    toolbar.append(language, copy);
    pre.tabIndex = 0;
    pre.replaceWith(block); block.append(toolbar, pre);
  }
  const feedback = document.createElement("p");
  feedback.className = "markdown-feedback"; feedback.setAttribute("role", "status"); feedback.hidden = true;
  body.addEventListener("click", async event => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest("a");
    if (!link || !body.contains(link)) return;
    event.preventDefault();
    const url = externalUrl(link.getAttribute("href") ?? "");
    if (!url) return;
    try {
      const result = await bridge.openExternal(url);
      feedback.hidden = result.ok;
      feedback.textContent = result.ok ? "" : result.error;
    } catch {
      feedback.hidden = false; feedback.textContent = "无法打开链接，请稍后重试。";
    }
  });
  body.append(feedback);
  return body;
}
