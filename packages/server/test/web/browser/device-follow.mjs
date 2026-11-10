// Browser check that the call follows the system's default microphone, in a real headless Chrome.
//
// Usage: pnpm --filter agentvox browser:device-follow   (macOS Chrome; VOX_E2E_CHROME overrides)
//
// It bundles `device-follow-page.ts` (the real VoiceClient and device line), serves it on an
// ephemeral loopback port, opens it in a throwaway Chrome with fake media devices, runs the check
// over the DevTools protocol, and prints one pass/fail line per claim; it exits 1 if any fails.
// See the page module's comment for what the check proves and what it cannot.
//
// Chrome runs with `--mute-audio`: the check plays a tone as the model's voice, and it must never
// reach the machine's speakers.
//
// It runs outside `pnpm test`: Chrome's own sandbox cannot start inside the test wrapper's, and CI
// has no Chrome. It never touches the bridge or its port. The Chrome it starts has its own profile
// directory and process group, and is stopped by the pid it was given, never by name or port.
//
// @see https://chromedevtools.github.io/devtools-protocol/
// @see https://webrtc.org/getting-started/testing (fake media flags)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import WebSocket from "ws";

const CHROME = process.env.VOX_E2E_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Longest the whole check may take, Chrome's start included. */
const CHECK_TIMEOUT_MS = 60_000;

const here = dirname(fileURLToPath(import.meta.url));

/** Bundles the page module into one script, as the companion page's own build does. */
async function bundle() {
  const result = await build({
    entryPoints: [join(here, "device-follow-page.ts")],
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "warning",
  });
  const [file] = result.outputFiles;
  if (file === undefined) throw new Error("esbuild produced no page script");
  return file.text;
}

/** Serves the page and its script on 127.0.0.1 at a port the system picks. */
async function serve(script) {
  const server = createServer((request, response) => {
    if (request.url === "/page.js") {
      response.setHeader("content-type", "text/javascript");
      response.end(script);
      return;
    }
    response.setHeader("content-type", "text/html");
    response.end('<!doctype html><meta charset="utf-8"><script type="module" src="/page.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** One DevTools protocol connection to the page target. */
async function devtools(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  let next = 0;
  const pending = new Map();
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString("utf8"));
    const settle = pending.get(message.id);
    if (settle === undefined) return;
    pending.delete(message.id);
    settle(message);
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      next += 1;
      pending.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  return { send, close: () => socket.close() };
}

/** Starts Chrome with fake devices and returns it with its DevTools page URL. */
async function launch(profile) {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set VOX_E2E_CHROME)`);
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      // The stand-in's tone plays through the page's audio element; nothing may reach the speakers.
      "--mute-audio",
      "about:blank",
    ],
    { detached: true, stdio: "ignore" },
  );
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 20_000;
  while (!existsSync(portFile)) {
    if (Date.now() > deadline) throw new Error("Chrome never opened its DevTools port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const port = readFileSync(portFile, "utf8").split("\n")[0]?.trim() ?? "";
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((target) => target.type === "page");
  if (page === undefined) throw new Error("Chrome opened no page");
  return { chrome, url: page.webSocketDebuggerUrl };
}

/** The claims the check makes, each judged from what the page observed. */
function judge(o) {
  return [
    ["the call moved to the new default input", o.moved.label === o.inputs[1], `${o.before.label} -> ${String(o.moved.label)}`],
    ["the move needed no renegotiation", o.renegotiations === 0 && o.moved.signaling === "stable", `${String(o.renegotiations)} negotiationneeded, signaling ${o.moved.signaling}`],
    ["the call stayed connected", o.moved.connection === "connected", o.moved.connection],
    ["the sender's RTP kept flowing to the far side", o.moved.bytes > o.before.bytes, `bytes received ${String(o.before.bytes)} -> ${String(o.moved.bytes)}`],
    ["the old capture was stopped", o.moved.oldTrack === "ended", o.moved.oldTrack],
    ["the device line shows the new input", o.moved.line === `🎙 ${String(o.inputs[1])} · 🔈 System default`, o.moved.line],
    ["the output stayed on the default sink", o.before.sinkId === "", `sinkId ${JSON.stringify(o.before.sinkId)}`],
    ["a move while muted gives a muted microphone", o.mutedMove.label === o.inputs[0] && o.mutedMove.enabled === false && o.mutedMove.oldTrack === "ended", `${String(o.mutedMove.label)}, enabled ${String(o.mutedMove.enabled)}`],
    [
      "a default that cannot be opened leaves the call on its old track, and says so",
      o.failedMove.sameTrack && o.failedMove.track === "live" && o.failedMove.problem === "kept-previous" && o.failedMove.state === "live",
      `same track ${String(o.failedMove.sameTrack)}, ${o.failedMove.track}, ${String(o.failedMove.problem)}, call ${o.failedMove.state}`,
    ],
    ["nothing went wrong on the call", o.errors.length === 0, o.errors.join("; ") || "no errors"],
  ];
}

async function main() {
  const script = await bundle();
  const server = await serve(script);
  const profile = mkdtempSync(join(tmpdir(), "agentvox-device-follow-"));
  let chrome = null;
  try {
    const launched = await launch(profile);
    chrome = launched.chrome;
    const page = await devtools(launched.url);
    try {
      await page.send("Runtime.enable");
      await page.send("Page.navigate", { url: `http://127.0.0.1:${String(server.address().port)}/` });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const probe = await page.send("Runtime.evaluate", { expression: "typeof window.runDeviceFollowCheck", returnByValue: true });
        if (probe.result?.result?.value === "function") break;
        if (Date.now() > deadline) throw new Error("the check page never loaded");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const run = await page.send("Runtime.evaluate", { expression: "window.runDeviceFollowCheck()", returnByValue: true, awaitPromise: true, userGesture: true });
      const failure = run.result?.exceptionDetails;
      if (failure !== undefined) throw new Error(`page: ${failure.exception?.description ?? failure.text}`);
      const observations = run.result?.result?.value;
      console.log(`inputs: ${observations.inputs.join(", ")}`);
      const verdicts = judge(observations);
      for (const [claim, ok, detail] of verdicts) console.log(`- [${ok ? "pass" : "FAIL"}] ${claim}: ${detail}`);
      console.log(`- [note] the far side's audioLevel is ${String(observations.moved.level)}: Chrome's fake inputs carry no level, so this check sees packets flow, not the new device's sound`);
      return verdicts.every(([, ok]) => ok);
    } finally {
      page.close();
    }
  } finally {
    if (chrome?.pid !== undefined) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

const timeout = setTimeout(() => {
  console.error("device-follow check: timed out");
  process.exit(1);
}, CHECK_TIMEOUT_MS);
main().then(
  (ok) => {
    clearTimeout(timeout);
    console.log(ok ? "device-follow check: all claims passed" : "device-follow check: FAILED");
    process.exitCode = ok ? 0 : 1;
  },
  (err) => {
    clearTimeout(timeout);
    console.error(`device-follow check: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
