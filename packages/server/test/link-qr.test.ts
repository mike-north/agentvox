/**
 * Tests for the phone link's QR code in the terminal. The image only helps if a phone reads back
 * exactly the link, so the PNG is decoded with Node's own inflate and an independent QR decoder
 * (jsQR) rather than compared with the encoder's output. The escapes are checked against the
 * protocols' published framing, and the fallback file against the owner-only modes the link (a
 * credential until its call starts) requires.
 *
 * @see https://sw.kovidgoyal.net/kitty/graphics-protocol/ (Kitty graphics protocol)
 * @see https://iterm2.com/documentation-images.html (iTerm2 inline images protocol)
 * @see https://www.w3.org/TR/png-3/ (PNG: signature, chunk layout, CRC, filter type 0)
 */
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import jsqr from "jsqr";
import { describe, expect, it } from "vitest";
import { iterm2Image, kittyImage, presentLinkQr, qrPng, terminalImageProtocol, writePrivatePng } from "../src/link-qr.js";
import { qrModules } from "../src/web/qr.js";

// jsQR is CommonJS; under NodeNext its default import is the module, whose `default` is the decoder.
const jsQR = jsqr.default;

/** A link shaped like a real phone link: a presigned page URL plus a long base64url key fragment. */
const LINK =
  "https://example-mailbox.s3.us-east-2.amazonaws.com/calls/fgrBYiAwY1UOGgJMXtQr7A/index.html?" +
  "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261102%2Fus-east-2%2Fs3%2Faws4_request" +
  "&X-Amz-Date=20261102T054831Z&X-Amz-Expires=900&X-Amz-Signature=" +
  "0".repeat(64) +
  "&X-Amz-SignedHeaders=host#m=" +
  "eyJ2IjoxLCJpZCI6ImZnckJZaUF3WTFVT0dnSk1YdFFyN0EiLCJrZXkiOi".repeat(8);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface Chunk {
  readonly type: string;
  readonly data: Buffer;
}

/** Splits a PNG into its chunks, checking each chunk's CRC as a decoder would. */
function chunks(png: Buffer): Chunk[] {
  expect([...png.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
  const found: Chunk[] = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const typed = png.subarray(offset + 4, offset + 8 + length);
    expect(png.readUInt32BE(offset + 8 + length)).toBe(crc32(typed));
    found.push({ type: typed.subarray(0, 4).toString("latin1"), data: typed.subarray(4) });
    offset += 12 + length;
  }
  return found;
}

/** Decodes an 8-bit greyscale, filter-0 PNG into RGBA pixels for jsQR. */
function decodeGreyPng(png: Buffer): { data: Uint8ClampedArray; width: number; height: number } {
  const parts = chunks(png);
  const header = parts.find((c) => c.type === "IHDR")?.data;
  if (header === undefined) throw new Error("no IHDR");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  expect([header[8], header[9], header[10], header[11], header[12]]).toEqual([8, 0, 0, 0, 0]);
  expect(parts.at(-1)?.type).toBe("IEND");
  const raw = inflateSync(Buffer.concat(parts.filter((c) => c.type === "IDAT").map((c) => c.data)));
  expect(raw.length).toBe((width + 1) * height);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width + 1)]).toBe(0);
    for (let x = 0; x < width; x++) {
      const grey = raw[y * (width + 1) + 1 + x] ?? 0;
      data.fill(grey, (y * width + x) * 4, (y * width + x) * 4 + 3);
      data[(y * width + x) * 4 + 3] = 255;
    }
  }
  return { data, width, height };
}

/** One Kitty graphics escape: its control keys and its base64 payload, and the escape itself. */
interface KittyFrame {
  readonly keys: string;
  readonly payload: string;
  readonly escape: string;
}

/** Splits text into Kitty graphics escapes (`ESC _G keys ; payload ESC \\`), failing on anything else. */
function kittyFrames(escapes: string): KittyFrame[] {
  const terminator = "\x1b\\";
  const pieces = escapes.split(terminator);
  expect(pieces.pop()).toBe("");
  return pieces.map((piece) => {
    expect(piece.startsWith("\x1b_G")).toBe(true);
    const body = piece.slice(3);
    const split = body.indexOf(";");
    return { keys: body.slice(0, split), payload: body.slice(split + 1), escape: piece + terminator };
  });
}

describe("terminalImageProtocol", () => {
  it.each([
    ["Kitty, by its window marker", { KITTY_WINDOW_ID: "3" }, "kitty"],
    ["Kitty, by its TERM", { TERM: "xterm-kitty" }, "kitty"],
    ["Ghostty, by TERM_PROGRAM", { TERM_PROGRAM: "ghostty" }, "kitty"],
    ["Ghostty, by its TERM", { TERM: "xterm-ghostty" }, "kitty"],
    ["iTerm2, by TERM_PROGRAM", { TERM_PROGRAM: "iTerm.app" }, "iterm2"],
    ["iTerm2 over ssh, by LC_TERMINAL", { LC_TERMINAL: "iTerm2", TERM: "xterm-256color" }, "iterm2"],
    ["WezTerm", { TERM_PROGRAM: "WezTerm" }, "iterm2"],
    ["Apple Terminal", { TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" }, null],
    ["an unknown terminal", { TERM: "xterm-256color" }, null],
    ["iTerm2 inside tmux", { TERM_PROGRAM: "iTerm.app", TMUX: "/tmp/tmux-501/default,1,0" }, null],
    ["Kitty inside screen", { KITTY_WINDOW_ID: "3", TERM: "screen-256color" }, null],
    ["Ghostty inside Zellij", { TERM_PROGRAM: "ghostty", ZELLIJ: "0" }, null],
    // Regression: markers inherited from a Kitty or iTerm2 shell sent escapes to an editor's
    // terminal, which swallowed them, so the person saw no code and got no file.
    ["VS Code launched from Kitty", { TERM_PROGRAM: "vscode", KITTY_WINDOW_ID: "3" }, null],
    ["VS Code launched from iTerm2", { TERM_PROGRAM: "vscode", LC_TERMINAL: "iTerm2" }, null],
  ])("%s", (_label, env, expected) => {
    expect(terminalImageProtocol(env)).toBe(expected);
  });
});

describe("qrPng", () => {
  it("is a valid greyscale PNG that a QR decoder reads back as exactly the link", () => {
    const modules = qrModules(LINK);
    const png = qrPng(modules, 4);
    const image = decodeGreyPng(png);

    expect(image.width).toBe(modules.size * 4);
    expect(image.height).toBe(modules.size * 4);
    expect(jsQR(image.data, image.width, image.height)?.data).toBe(LINK);
  });

  it("draws a dark module black and the quiet zone white", () => {
    const modules = qrModules("https://example.test/x");
    const image = decodeGreyPng(qrPng(modules, 2));
    // The top-left pixel is quiet zone; the finder pattern starts four modules in.
    expect(image.data[0]).toBe(255);
    const finder = (4 * 2 * image.width + 4 * 2) * 4;
    expect(image.data[finder]).toBe(0);
  });
});

describe("kittyImage", () => {
  const png = qrPng(qrModules(LINK), 6);
  const escapes = kittyImage(png);
  const frames = kittyFrames(escapes);

  it("transmits and shows a PNG in one go, asking the terminal not to answer", () => {
    expect(frames[0]?.keys).toBe(`a=T,f=100,t=d,q=2,m=${frames.length > 1 ? "1" : "0"}`);
  });

  it("splits the payload into chunks of at most 4096 bytes, marking all but the last as continued", () => {
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.payload.length).toBeLessThanOrEqual(4096);
    expect(frames.slice(1, -1).every((f) => f.keys === "m=1")).toBe(true);
    expect(frames.at(-1)?.keys).toBe("m=0");
    expect(frames.map((f) => f.escape).join("")).toBe(escapes);
  });

  it("carries the PNG unchanged", () => {
    expect(Buffer.from(frames.map((f) => f.payload).join(""), "base64").equals(png)).toBe(true);
  });
});

describe("iterm2Image", () => {
  it("is one OSC 1337 inline file escape with the PNG's size, ended by BEL", () => {
    const png = qrPng(qrModules(LINK), 6);
    const escape = iterm2Image(png);
    const prefix = `\x1b]1337;File=inline=1;size=${String(png.length)};preserveAspectRatio=1:`;

    expect(escape.startsWith(prefix)).toBe(true);
    expect(escape.endsWith("\x07")).toBe(true);
    const payload = escape.slice(prefix.length, -1);
    expect(payload).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(Buffer.from(payload, "base64").equals(png)).toBe(true);
  });
});

describe("writePrivatePng", () => {
  it.skipIf(process.platform === "win32")("writes the file owner-only, in a fresh owner-only directory", () => {
    const parent = mkdtempSync(join(tmpdir(), "link-qr-test-"));
    const path = writePrivatePng(Buffer.from("png bytes"), parent);

    expect(dirname(dirname(path))).toBe(parent);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).toBe("png bytes");
  });

  it("makes a new directory on every call, so two links never share a file", () => {
    const parent = mkdtempSync(join(tmpdir(), "link-qr-test-"));
    expect(writePrivatePng(Buffer.from("a"), parent)).not.toBe(writePrivatePng(Buffer.from("b"), parent));
  });
});

describe("presentLinkQr", () => {
  it("draws the code inline for a Kitty-protocol terminal, writing no file", () => {
    const parent = mkdtempSync(join(tmpdir(), "link-qr-test-"));
    const shown = presentLinkQr(LINK, { env: { TERM_PROGRAM: "ghostty" }, fileParent: parent });

    expect(shown.kind).toBe("inline");
    expect(readdirSync(parent)).toEqual([]);
    expect(shown.text).toContain("\x1b_Ga=T,f=100");
    expect(shown.text.endsWith("\n")).toBe(true);
  });

  it("draws the code inline for iTerm2", () => {
    const shown = presentLinkQr(LINK, { env: { TERM_PROGRAM: "iTerm.app" } });

    expect(shown.kind).toBe("inline");
    expect(shown.text).toContain("\x1b]1337;File=inline=1");
  });

  it("saves a scannable PNG and names it when the terminal has no image protocol", () => {
    const parent = mkdtempSync(join(tmpdir(), "link-qr-test-"));
    const shown = presentLinkQr(LINK, { env: { TERM_PROGRAM: "Apple_Terminal" }, fileParent: parent });

    expect(shown.kind).toBe("file");
    expect(shown.text).not.toContain("\x1b");
    const path = /: (\S+\.png)\n/.exec(shown.text)?.[1] ?? "";
    expect(path.startsWith(parent)).toBe(true);
    const image = decodeGreyPng(readFileSync(path));
    expect(jsQR(image.data, image.width, image.height)?.data).toBe(LINK);
  });
});
