/**
 * Typed DOM lookups for the companion page. The page's markup is static, so a missing or
 * mistyped element is a programming error and fails loudly at startup instead of propagating
 * `null` through the UI code.
 */

/** Looks up `#id` and verifies it is an instance of `ctor` (e.g. `HTMLButtonElement`). */
export function requireElement<T extends HTMLElement>(id: string, ctor: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof ctor)) {
    throw new Error(`companion page markup is missing #${id} (expected ${ctor.name})`);
  }
  return el;
}

/** Creates an element with optional class and text content. */
export function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
