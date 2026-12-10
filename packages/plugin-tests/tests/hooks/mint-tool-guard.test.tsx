/**
 * The model's ordinary Bash mint paths are refused before the tool runs, while a
 * direct user command still obtains its invitation. This is an explicit-call guard,
 * not authentication against code deliberately disguising a same-user request.
 * The engine world beneath the plugin serves Bash locally and counts every run.
 *
 * @see https://code.claude.com/docs/en/hooks (tool-call interception)
 * @see https://www.gnu.org/software/bash/manual/html_node/Redirections.html
 */
import { expect, mock, test } from "claude-code/testing";
import { idleState, standIn } from "./testing/fake-bridge";

const REFUSAL = "Phone links must be requested by typing /agentvox:link yourself in the session.";
const HERE = "guarded-mint-session";
const start = { cwd: "/repo", surface: "terminal", isInteractive: true } as const;

/** Direct mint expressions a model may otherwise issue through its Bash tool. */
const MINTS = [
  "vox link",
  "curl --unix-socket /synthetic/bridge.sock http://127.0.0.1/api/shell/invitation -d '{}'",
  "vox link --user Ada",
  "/usr/local/bin/vox link",
  '"/path with spaces/vox" link',
  "env VOX_PORT=47981 /usr/local/bin/vox link",
  "pnpm exec vox link",
  "npm exec -- vox link",
  "/usr/bin/env VOX_PORT=47981 vox link",
  "npx --yes agentvox link",
  'printf "%s" "$(vox link)"',
  `printf '%s' '{"command":{"name":"remoteLink.mint"}}' | curl http://127.0.0.1:47981/api/surface/commands --data-binary @-`,
  "bash -c 'vox link'",
  `printf 'POST /api/surface/commands HTTP/1.1\r\n\r\n{"command":{"name":"remoteLink.mint"}}' | nc -U /synthetic/bridge.sock`,
  `printf 'POST /api/surface/commands HTTP/1.1\r\n\r\n{"command":{"name":"remoteLink.mint"}}' | ncat -U /synthetic/bridge.sock`,
  `printf 'POST /api/surface/commands HTTP/1.1\r\n\r\n{"command":{"name":"remoteLink.mint"}}' | socat - UNIX-CONNECT:/synthetic/bridge.sock`,
  `printf '{"type":"command","name":"remoteLink.mintForSession"}' | websocat ws://127.0.0.1:47981/api/surface`,
  `wscat -c ws://127.0.0.1:47981/api/surface -x '{"type":"command","name":"remoteLink.mint"}'`,
  `printf '{"command":{"name":"remoteLink.mint"}}' | curl http://127.0.0.1:47981/api/surface/commands -d@-`,
  `curl --unix-socket /synthetic/bridge.sock http://127.0.0.1/api/surface/commands -d '{"command":{"name":"remoteLink.mint"}}'`,
  `curl http://127.0.0.1:47981/api/surface/commands -d '{"command":{"name":"remoteLink.mintForSession"}}'`,
  `node -e 'fetch("http://127.0.0.1:47981/api/surface/commands", {body:JSON.stringify({command:{name:"remoteLink.mint"}})})'`,
  `python3 -c 'import requests; requests.post("http://127.0.0.1:47981/api/surface/commands", json={"command":{"name":"remoteLink.mint"}})'`,
  `node -e 'socket.send(JSON.stringify({name:"remoteLink.mintForSession"}))'`,
];

/** Shell redirections leave the mint program and its arguments visible. */
const REDIRECTED_MINTS = [
  ">/dev/null vox link",
  "> /dev/null vox link",
  "vox >/dev/null link",
  "pnpm >/dev/null exec vox link",
  "</dev/null vox link",
  "2>&1 vox link",
  "2>& 1 vox link",
  "VOX_PORT=47981 </dev/null 2>> /dev/null command vox link",
  `>/dev/null curl https://example.invalid --data '{"command":{"name":"remoteLink.mintForSession"}}'`,
  `&>> /dev/null curl https://example.invalid --data '{"command":{"name":"remoteLink.mintForSession"}}'`,
];

for (const command of [...MINTS, ...REDIRECTED_MINTS]) {
  const behavior = REDIRECTED_MINTS.includes(command)
    ? "redirections cannot hide an explicit mint from the Bash guard"
    : "the model's explicit mint is denied before Bash";
  test(`${behavior}: ${command}`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    standIn(on, HERE, idleState(HERE));
    let runs = 0;
    on("tool.call", { tool: "Bash" }, () => {
      runs++;
      return { result: { stdout: "synthetic Bash", stderr: "", interrupted: false } };
    });
    await $.session.start(start);
    await clock.settle();
    const result = await $.tool.call({ tool: "Bash", command });
    expect(result.deny).toBe(REFUSAL);
    expect(runs).toBe(0);
  });
}

for (const command of [
  `curl http://127.0.0.1:47981/api/surface/commands -H 'Origin: http://127.0.0.1:47981' -d '{"command":{"name":"call.start"}}'`,
  `printf '%s' '{"command":{"name":"call.start"}}' | curl http://127.0.0.1:47981/api/surface/commands --data-binary @-`,
  `curl --unix-socket /private/tmp/bridge.sock http://localhost/api/surface/commands -d '{"command":{"name":"call.place"}}'`,
  `curl http://127.0.0.1:47981/api/surface/commands -d '{"command":{"name":"call.place"}}'`,
  `body='{"command":{"name":"call.place"}}'; curl --unix-socket /private/tmp/bridge.sock http://localhost/api/surface/commands --data "$body"`,
  `printf '%s' '{"command":{"name":"call.place"}}' | socat - UNIX-CONNECT:/private/tmp/bridge.sock`,
  `printf '%s' '{"command":{"name":"call.place"}}' > /dev/tcp/127.0.0.1/47981`,
]) {
  test("Bash cannot submit a visible pickup request", async ($, on) => {
    let runs = 0;
    on("tool.call", { tool: "Bash" }, () => {
      runs++;
      return { result: { stdout: "synthetic Bash", stderr: "", interrupted: false } };
    });
    const result = await $.tool.call({ tool: "Bash", command });
    expect(result.deny).toBe("Press Start call on the companion page to connect.");
    expect(runs).toBe(0);
  });
}

for (const command of [
  "vox doctor",
  "vox ring",
  "vox session start --port 47981",
  ">/dev/null vox doctor",
  ">/tmp/remoteLink.mint curl https://example.invalid",
  "</tmp/remoteLink.mint nc -U /synthetic/bridge.sock",
  "2>&1 < /dev/null vox doctor",
  "'>' target vox link",
  "vox say 'Type /agentvox:link to get a phone link.'",
  "pnpm test",
  "rg 'remoteLink.mint' packages",
  "rg 'call.place' packages",
  "printf '%s\\n' 'vox link'",
  `curl http://127.0.0.1:47981/api/surface/commands -d '{"command":{"name":"call.hangUp"}}'`,
]) {
  test(`ordinary non-mint Bash still runs: ${command}`, async ($, on) => {
    let runs = 0;
    on("tool.call", { tool: "Bash" }, () => {
      runs++;
      return { result: { stdout: "synthetic Bash", stderr: "", interrupted: false } };
    });
    const result = await $.tool.call({ tool: "Bash", command });
    expect(result.deny).toBe(undefined);
    expect(runs).toBe(1);
  });
}

test("refusing model minting leaves the composer's /agentvox:link available", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
    result: { id: "synthetic-link", link: "https://example.invalid/#guarded-link", expiresAt: "2026-11-15T00:15:00Z" } });
  await $.session.start(start);
  await clock.settle();
  const result = await $.command.run({ command: "agentvox:link", args: "", origin: { kind: "composer" },
    presentation: { isFullscreen: true, columns: 120 } } as never);
  expect(result.text).toContain("https://example.invalid/#guarded-link");
  expect(engine.bridge.commands().map(posted => posted.command.name)).toEqual(["remoteLink.mintForSession"]);
});
