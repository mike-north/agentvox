/**
 * Tests for the remote link's QR code. A code is only useful if a scanner reads back exactly the
 * link, so the main check decodes the rendered modules with an independent decoder (jsQR) rather
 * than comparing against the encoder's own output.
 *
 * @see https://www.iso.org/standard/62021.html (ISO/IEC 18004, QR Code)
 */
import jsqr from "jsqr";
import { describe, expect, it } from "vitest";
import { QR_QUIET_ZONE, type QrModules, qrModules, qrPath } from "../../src/web/qr.js";

// jsQR is CommonJS; under NodeNext its default import is the module, whose `default` is the decoder.
const jsQR = jsqr.default;

/** A link shaped like a real remote link: a presigned page URL plus a long base64url fragment. */
const LONG_LINK =
  "https://example-mailbox.s3.us-east-2.amazonaws.com/calls/fgrBYiAwY1UOGgJMXtQr7A/index.html?" +
  "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261102%2Fus-east-2%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20261102T054831Z&X-Amz-Expires=900&X-Amz-Signature=" +
  "0".repeat(64) +
  "&X-Amz-SignedHeaders=host#m=" +
  "eyJ2IjoxLCJpZCI6ImZnckJZaUF3WTFVT0dnSk1YdFFyN0EiLCJrZXkiOi".repeat(24);

/** Draws the modules as an RGBA image, `scale` pixels per module, for the decoder. */
function rasterize(modules: QrModules, scale: number): { data: Uint8ClampedArray; width: number } {
  const width = modules.size * scale;
  const data = new Uint8ClampedArray(width * width * 4);
  for (let py = 0; py < width; py++) {
    for (let px = 0; px < width; px++) {
      const dark = modules.dark[Math.floor(py / scale)]?.[Math.floor(px / scale)] === true;
      const i = (py * width + px) * 4;
      data.fill(dark ? 0 : 255, i, i + 3);
      data[i + 3] = 255;
    }
  }
  return { data, width };
}

/** Rebuilds the module grid from a path made only of `M x y h w v1 h-w z` runs. */
function gridFromPath(path: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  for (const m of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    const [x, y, w] = [Number(m[1]), Number(m[2]), Number(m[3])];
    for (let i = 0; i < w; i++) {
      const row = grid[y];
      if (row !== undefined) row[x + i] = true;
    }
  }
  return grid;
}

describe("qrModules", () => {
  it("encodes a full-length remote link that a scanner reads back exactly", () => {
    expect(LONG_LINK.length).toBeGreaterThan(1700);
    const modules = qrModules(LONG_LINK);
    const { data, width } = rasterize(modules, 4);
    expect(jsQR(data, width, width)?.data).toBe(LONG_LINK);
  });

  it("leaves a light quiet zone of four modules on every side", () => {
    const { size, dark } = qrModules("https://example.com/");
    for (let i = 0; i < size; i++) {
      for (let q = 0; q < QR_QUIET_ZONE; q++) {
        expect(dark[q]?.[i]).toBe(false);
        expect(dark[size - 1 - q]?.[i]).toBe(false);
        expect(dark[i]?.[q]).toBe(false);
        expect(dark[i]?.[size - 1 - q]).toBe(false);
      }
    }
  });
});

describe("qrPath", () => {
  it("fills exactly the dark modules", () => {
    const modules = qrModules(LONG_LINK);
    const grid = gridFromPath(qrPath(modules), modules.size);
    expect(grid).toEqual(modules.dark.map((row) => [...row]));
  });

  it("is empty when nothing is dark", () => {
    expect(qrPath({ size: 2, dark: [[false, false], [false, false]] })).toBe("");
  });

  it("merges a horizontal run into one rectangle", () => {
    expect(qrPath({ size: 3, dark: [[false, true, true], [false, false, false], [true, false, false]] })).toBe(
      "M1 0h2v1h-2zM0 2h1v1h-1z",
    );
  });
});
