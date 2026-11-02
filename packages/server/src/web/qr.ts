/**
 * QR code for a remote link, so the phone can open it with its camera instead of the link being
 * copied across devices by hand.
 *
 * DOM-free: it turns text into a module matrix and an SVG path, and `main.ts` puts the path in
 * the page. The code is always drawn dark on light whatever the page theme, because many phone
 * scanners cannot read an inverted code.
 *
 * The encoder picks the smallest code that holds the link at error correction L, then raises the
 * correction level as far as that same size allows, so the code is no denser than it must be and
 * as forgiving of glare or blur as its size permits.
 */
import { encode } from "uqr";

/** Quiet zone in modules; the QR specification asks for four on every side. */
export const QR_QUIET_ZONE = 4;

/** An encoded code: `dark[y][x]` is true for a dark module, quiet zone included. */
export interface QrModules {
  readonly size: number;
  readonly dark: readonly (readonly boolean[])[];
}

/** Encodes `text` as a QR code (byte mode, at least error correction L) with its quiet zone. */
export function qrModules(text: string): QrModules {
  const { size, data } = encode(text, { ecc: "L", boostEcc: true, border: QR_QUIET_ZONE });
  return { size, dark: data };
}

/**
 * An SVG path that fills exactly the dark modules, one unit per module, for a `viewBox` of
 * `0 0 size size`. Horizontal runs of dark modules are merged into one rectangle each, which keeps
 * the path short for a dense code.
 */
export function qrPath(modules: QrModules): string {
  const parts: string[] = [];
  modules.dark.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== true) {
        x++;
        continue;
      }
      const start = x;
      while (row[x] === true) x++;
      parts.push(`M${String(start)} ${String(y)}h${String(x - start)}v1h-${String(x - start)}z`);
    }
  });
  return parts.join("");
}
