/**
 * The phone link's QR code in the terminal, so the person who ran `vox link` (or `vox session
 * start`) can scan the link with their phone instead of carrying a long URL across devices.
 *
 * A phone link is a presigned S3 address plus its key in the `#m=` fragment, so its code is dense
 * (well over a hundred modules a side). Text-cell art cannot draw that at a scannable size in a
 * normal window, so this module draws the code as a PNG image: inline through the Kitty graphics
 * protocol (Kitty, Ghostty) or iTerm2's inline image protocol (iTerm2, WezTerm), and otherwise
 * into a private PNG file whose path is printed for the person to open.
 *
 * It draws only for a person: the caller asks for it only when its output is a terminal, never
 * when a program reads the output. The link is a credential until its call starts, so the image
 * goes only to that terminal or to a file in a fresh owner-only (`0700`) directory, written
 * owner-only (`0600`). It is not responsible for deciding who may mint a link; the refusal of
 * Claude Code's agent tools happens before any link exists.
 *
 * The code uses the same encoder choice as the companion page (`web/qr.ts`): the smallest code at
 * error correction L, raised as far as that size allows, drawn dark on light with a four-module
 * quiet zone.
 *
 * @see https://sw.kovidgoyal.net/kitty/graphics-protocol/ (Kitty graphics protocol)
 * @see https://iterm2.com/documentation-images.html (iTerm2 inline images protocol)
 * @see https://www.w3.org/TR/png-3/ (PNG)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { PRIVATE_FILE_MODE } from "./private-files.js";
import { qrModules, type QrModules } from "./web/qr.js";

/** How a terminal can show an image inline, or null when it has no protocol this module speaks. */
export type TerminalImageProtocol = "kitty" | "iterm2";

/**
 * Which inline image protocol the terminal behind this environment speaks, from the variables the
 * terminals set themselves. Inside tmux or screen the answer is null: they swallow image escapes
 * unless passthrough is configured, which a program cannot see, so the file is the reliable path;
 * Zellij likewise.
 */
export function terminalImageProtocol(env: NodeJS.ProcessEnv): TerminalImageProtocol | null {
  const term = env["TERM"] ?? "";
  if (nonEmpty(env["TMUX"]) || nonEmpty(env["ZELLIJ"]) || term.startsWith("screen")) return null;
  const program = env["TERM_PROGRAM"] ?? "";
  if (program === "ghostty") return "kitty";
  if (program === "iTerm.app" || program === "WezTerm") return "iterm2";
  // A terminal that names itself, such as an editor's integrated terminal, is the one drawing,
  // even when markers inherited from a Kitty or iTerm2 shell that launched it are still set.
  if (program !== "") return null;
  if (nonEmpty(env["KITTY_WINDOW_ID"]) || term === "xterm-kitty" || term === "xterm-ghostty") return "kitty";
  // LC_TERMINAL is iTerm2's own marker, and it survives ssh where TERM_PROGRAM does not.
  if (env["LC_TERMINAL"] === "iTerm2") return "iterm2";
  return null;
}

function nonEmpty(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

/**
 * Pixels per module for the inline image: as large as fits a target of about 560 pixels, never
 * under 4 (below that a phone camera struggles with a dense code) and never over 10.
 */
function inlineScale(modules: QrModules): number {
  return Math.min(10, Math.max(4, Math.floor(560 / modules.size)));
}

/** Pixels per module for the file: large, since an image viewer scales it to the window. */
const FILE_SCALE = 12;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/**
 * The code as an 8-bit greyscale PNG, `scale` pixels per module, quiet zone included: black
 * (0) for a dark module and white (255) for a light one.
 */
export function qrPng(modules: QrModules, scale: number): Buffer {
  const width = modules.size * scale;
  const stride = width + 1;
  const raw = Buffer.alloc(stride * width, 255);
  for (let y = 0; y < width; y++) {
    raw[y * stride] = 0; // filter type None
    const row = modules.dark[Math.floor(y / scale)] ?? [];
    for (let x = 0; x < width; x++) {
      if (row[Math.floor(x / scale)] === true) raw[y * stride + 1 + x] = 0;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(width, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // colour type: greyscale
  // compression, filter and interlace methods stay 0
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Largest base64 payload of one Kitty graphics escape, as the protocol requires. */
const KITTY_CHUNK = 4096;

/**
 * Kitty graphics escapes that transmit and show `png` at the cursor. `q=2` asks the terminal not
 * to answer: an answer would arrive on the terminal's input after this program has exited.
 */
export function kittyImage(png: Buffer): string {
  const payload = png.toString("base64");
  const parts: string[] = [];
  for (let offset = 0; offset < payload.length; offset += KITTY_CHUNK) {
    const chunk = payload.slice(offset, offset + KITTY_CHUNK);
    const more = offset + KITTY_CHUNK < payload.length ? 1 : 0;
    const keys = offset === 0 ? `a=T,f=100,t=d,q=2,m=${String(more)}` : `m=${String(more)}`;
    parts.push(`\x1b_G${keys};${chunk}\x1b\\`);
  }
  return parts.join("");
}

/** The iTerm2 inline image escape that shows `png` at the cursor. */
export function iterm2Image(png: Buffer): string {
  return `\x1b]1337;File=inline=1;size=${String(png.length)};preserveAspectRatio=1:${png.toString("base64")}\x07`;
}

/**
 * Writes `png` as `phone-link-qr.png` in a fresh owner-only directory under `parent` and returns
 * its path. The file is created owner-only and never replaces an existing one.
 */
export function writePrivatePng(png: Buffer, parent: string = tmpdir()): string {
  const dir = mkdtempSync(join(parent, "vox-link-")); // mkdtemp creates the directory 0700
  const path = join(dir, "phone-link-qr.png");
  writeFileSync(path, png, { mode: PRIVATE_FILE_MODE, flag: "wx" });
  return path;
}

/** Where `presentLinkQr` looks for the terminal and, for the fallback, where it writes. */
export interface QrTarget {
  readonly env: NodeJS.ProcessEnv;
  /** Directory the fallback file's private directory is made in; the system temp directory by default. */
  readonly fileParent?: string;
}

/** What the terminal should show for the code: inline image escapes, or a note naming the file. */
export interface QrPresentation {
  readonly kind: "inline" | "file";
  /** Text to write to the terminal, ending in a newline. */
  readonly text: string;
}

/**
 * The QR code of `link` for a person at a terminal: drawn inline when the terminal speaks an image
 * protocol, otherwise written to a private PNG file and named. Throws only when the fallback file
 * cannot be written.
 */
export function presentLinkQr(link: string, target: QrTarget): QrPresentation {
  const modules = qrModules(link);
  const protocol = terminalImageProtocol(target.env);
  if (protocol !== null) {
    const png = qrPng(modules, inlineScale(modules));
    const image = protocol === "kitty" ? kittyImage(png) : iterm2Image(png);
    return { kind: "inline", text: `Scan with your phone's camera:\n${image}\n` };
  }
  const path = writePrivatePng(qrPng(modules, FILE_SCALE), target.fileParent);
  return {
    kind: "file",
    text:
      `QR code to scan with your phone: ${path}\n` +
      "Open it in an image viewer. It holds the link, so delete it once the call has started.\n",
  };
}
