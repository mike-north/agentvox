/**
 * Whiteboard panel: renders the board Claude presented (title, markdown via `marked`, Mermaid
 * diagram via `mermaid.render`) or an empty state when there is none.
 *
 * Content comes from Claude, not from the open web, but it is still treated as untrusted markup:
 * markdown goes through the hardened renderer in `markdown.ts`, and Mermaid runs with
 * `securityLevel: "strict"`.
 *
 * @see https://mermaid.js.org/config/usage.html
 */
import mermaid from "mermaid";
import type { Whiteboard } from "../core/contracts.js";
import { createElement } from "./dom.js";
import { renderMarkdown } from "./markdown.js";

let mermaidTheme: "dark" | "default" | null = null;
let renderSequence = 0;

function ensureMermaid(dark: boolean): void {
  const theme = dark ? "dark" : "default";
  if (mermaidTheme === theme) return;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme });
  mermaidTheme = theme;
}

/** Owns the DOM of the whiteboard panel. */
export class WhiteboardView {
  readonly #title: HTMLElement;
  readonly #body: HTMLElement;
  readonly #updated: HTMLElement;
  #board: Whiteboard | null = null;
  #token = 0;

  constructor(title: HTMLElement, body: HTMLElement, updated: HTMLElement) {
    this.#title = title;
    this.#body = body;
    this.#updated = updated;
    this.show(null);
  }

  /** Shows a board, or the empty state for `null`. */
  show(board: Whiteboard | null): void {
    this.#board = board;
    void this.#render();
  }

  /** Re-renders the current board (the color scheme changed, so Mermaid needs a new theme). */
  refresh(): void {
    void this.#render();
  }

  async #render(): Promise<void> {
    const board = this.#board;
    const token = ++this.#token;
    if (board === null) {
      this.#title.textContent = "Whiteboard";
      this.#updated.textContent = "";
      const empty = createElement("p", "empty", "Nothing on the whiteboard yet. Ask Claude to draw or present something.");
      this.#body.replaceChildren(empty);
      return;
    }

    this.#title.textContent = board.title;
    this.#updated.textContent = `Updated ${new Date(board.updatedAt).toLocaleTimeString()}`;
    const fragments: HTMLElement[] = [];

    if (board.markdown !== null) {
      const md = createElement("div", "markdown");
      md.innerHTML = renderMarkdown(board.markdown);
      fragments.push(md);
    }

    if (board.mermaid !== null) {
      const diagram = createElement("div", "diagram");
      try {
        ensureMermaid(window.matchMedia("(prefers-color-scheme: dark)").matches);
        renderSequence += 1;
        const { svg } = await mermaid.render(`mermaid-${String(renderSequence)}`, board.mermaid);
        diagram.innerHTML = svg;
      } catch (err) {
        diagram.className = "diagram error";
        diagram.textContent = `Could not render diagram: ${err instanceof Error ? err.message : String(err)}`;
        // Mermaid leaves a stray error container in <body> on failure.
        document.getElementById(`dmermaid-${String(renderSequence)}`)?.remove();
      }
      fragments.push(diagram);
    }

    if (token !== this.#token) return; // a newer board arrived while Mermaid was rendering
    this.#body.replaceChildren(...fragments);
  }
}
