/**
 * QR code for a remote link, so the phone can open it with its camera instead of the link being
 * copied across devices by hand.
 *
 * DOM-free: it turns text into a module matrix and an SVG path, and `main.ts` puts the path in
 * the page. The code is always drawn dark on light whatever the page theme, because many phone
 * scanners cannot read an inverted code.
 *
 * Remote links are long (their fragment carries two presigned URLs), so the encoder uses the
 * lowest error correction level to keep the code as small as the data allows; it is read off a
 * clean screen, where damage recovery is not needed.
 */
import { encode } from "uqr";

/** Quiet zone in modules; the QR specification asks for four on every side. */
export const QR_QUIET_ZONE = 4;

/** An encoded code: `dark[y][x]` is true for a dark module, quiet zone included. */
export interface QrModules {
  readonly size: number;
  readonly dark: readonly (readonly boolean[])[];
}

/** Encodes `text` as a QR code (byte mode, error correction L) with its quiet zone. */
export function qrModules(text: string): QrModules {
  const { size, data } = encode(text, { ecc: "L", border: QR_QUIET_ZONE });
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
