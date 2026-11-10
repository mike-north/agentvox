/**
 * What a call-loop run leaves in the user's Claude Code state, and what it removes, checked
 * against a scratch Claude home laid out as Claude Code lays out its own: `~/.claude.json` with a
 * `projects` map, and `~/.claude/` with `projects/<slug>/<session>.jsonl`, `sessions/<pid>.json`,
 * `session-env/<session>/`, `file-history/<session>/` and `shell-snapshots/`.
 *
 * @see https://code.claude.com/docs/en/settings
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  attributeChanges,
  changedProjects,
  findTraces,
  isLoopRunPath,
  leftoversBySession,
  projectEntries,
  projectSlug,
  removeLeftovers,
  sessionPid,
  type ClaudeHome,
} from "../../e2e/harness/claude-traces.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SESSION = "11111111-2222-4333-8444-555555555555";
const OTHER_SESSION = "99999999-8888-4777-8666-555555555555";
const RUN_DIR = "/private/var/folders/xy/T/agentvox-e2e-what-branch-AbC123";
const RUN_CWD = `${RUN_DIR}/session`;
const ROOT = "/Users/someone/Development/voice-claude";

/** A scratch Claude home with the user's own project and, optionally, the run's traces. */
function home(config: Record<string, unknown>): ClaudeHome {
  const root = scratchDir("agentvox-e2e-home-");
  const h: ClaudeHome = { configFile: join(root, ".claude.json"), dir: join(root, ".claude") };
  mkdirSync(h.dir);
  writeFileSync(h.configFile, JSON.stringify(config));
  return h;
}

function touch(h: ClaudeHome, rel: string, text = ""): string {
  const path = join(h.dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

describe("project entries", () => {
  it("are compared by content, whatever the key order", () => {
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: "a", allowedTools: [] } } }));
    const after = projectEntries(JSON.stringify({ numStartups: 9, projects: { [ROOT]: { allowedTools: [], lastSessionId: "a" } } }));
    expect(changedProjects(before, after)).toEqual([]);
  });

  // Bug: a run overwrote the root checkout's lastSessionId with the scratch session's id.
  it("report a changed lastSessionId by field name only", () => {
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: OTHER_SESSION } } }));
    const after = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: SESSION } } }));
    expect(changedProjects(before, after)).toEqual([{ project: ROOT, change: "changed", fields: ["lastSessionId"] }]);
  });

  it("report entries added and removed", () => {
    const before = projectEntries(JSON.stringify({ projects: { a: {} } }));
    const after = projectEntries(JSON.stringify({ projects: { b: {} } }));
    expect(changedProjects(before, after)).toEqual([
      { project: "a", change: "removed", fields: [] },
      { project: "b", change: "added", fields: [] },
    ]);
  });

  it("read as none when the config has no projects", () => {
    expect(projectEntries("{}").size).toBe(0);
  });
});

describe("who changed an entry", () => {
  const run = { sessionId: SESSION, dirs: [RUN_DIR, RUN_CWD] };

  // Bug: a run overwrote the root checkout's lastSessionId with the scratch session's id.
  it("blames the run for an entry that now names its session", () => {
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: OTHER_SESSION } } }));
    const after = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: SESSION } } }));
    expect(attributeChanges(changedProjects(before, after), after, run).byRun).toEqual([{ project: ROOT, change: "changed", fields: ["lastSessionId"] }]);
  });

  it("does not blame the run for another session ending meanwhile", () => {
    const third = "33333333-2222-4333-8444-555555555555";
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: OTHER_SESSION, lastCost: 1 } } }));
    const after = projectEntries(JSON.stringify({ projects: { [ROOT]: { lastSessionId: third, lastCost: 2 } } }));
    expect(attributeChanges(changedProjects(before, after), after, run)).toEqual({
      byRun: [],
      byOthers: [{ project: ROOT, change: "changed", fields: ["lastCost", "lastSessionId"] }],
    });
  });

  // Bug: another loop run purging its own folder while this run went on was blamed on this run.
  it("does not blame the run for another loop run purging its own folder", () => {
    const other = "/private/var/folders/xy/T/agentvox-e2e-stale-reply-v4lDzP/session";
    const before = projectEntries(JSON.stringify({ projects: { [other]: { hasTrustDialogAccepted: true } } }));
    const after = projectEntries(JSON.stringify({ projects: {} }));
    expect(attributeChanges(changedProjects(before, after), after, run)).toEqual({ byRun: [], byOthers: [{ project: other, change: "removed", fields: [] }] });
  });

  // A run overlapping another loop run (one from a harness without the run lock) sees that run's
  // entry appear, change and go; none of it is this run's doing.
  it("does not blame the run for another loop run adding or changing its own entry", () => {
    const other = "/private/var/folders/xy/T/agentvox-e2e-port-guard-Qw3rTy/session";
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: {} } }));
    const added = projectEntries(JSON.stringify({ projects: { [ROOT]: {}, [other]: { hasTrustDialogAccepted: true } } }));
    expect(attributeChanges(changedProjects(before, added), added, run)).toEqual({ byRun: [], byOthers: [{ project: other, change: "added", fields: [] }] });
    const changed = projectEntries(JSON.stringify({ projects: { [ROOT]: {}, [other]: { hasTrustDialogAccepted: true, lastCost: 1 } } }));
    expect(attributeChanges(changedProjects(added, changed), changed, run).byRun).toEqual([]);
  });

  it("still blames the run for its own folder's entry, which the loop-run exemption does not cover", () => {
    const before = projectEntries(JSON.stringify({ projects: {} }));
    const after = projectEntries(JSON.stringify({ projects: { [RUN_CWD]: { lastSessionId: SESSION } } }));
    expect(attributeChanges(changedProjects(before, after), after, run).byRun).toEqual([{ project: RUN_CWD, change: "added", fields: [] }]);
  });

  it("knows a loop run's directory and what is inside it, and nothing else", () => {
    expect(isLoopRunPath(RUN_DIR)).toBe(true);
    expect(isLoopRunPath(RUN_CWD)).toBe(true);
    expect(isLoopRunPath(ROOT)).toBe(false);
    expect(isLoopRunPath("/Users/someone/agentvox-e2e")).toBe(false);
  });

  // Bug: any removed entry counted against the run, so a user purging an unrelated project while
  // a run went on failed the run. The run's purge names only its own folder, which is not compared.
  it("does not blame the run for an entry someone else removed, and lists it", () => {
    const before = projectEntries(JSON.stringify({ projects: { [ROOT]: {} } }));
    const after = projectEntries(JSON.stringify({ projects: {} }));
    const { byRun, byOthers } = attributeChanges(changedProjects(before, after), after, run);
    expect(byRun).toEqual([]);
    expect(byOthers).toEqual([{ project: ROOT, change: "removed", fields: [] }]);
  });
});

describe("finding a run's traces", () => {
  it("finds none in a home the run never touched", () => {
    const h = home({ projects: { [ROOT]: { lastSessionId: OTHER_SESSION } } });
    touch(h, `projects/${projectSlug(ROOT)}/${OTHER_SESSION}.jsonl`);
    expect(findTraces(h, { sessionId: SESSION, dirs: [RUN_DIR, RUN_CWD] })).toEqual([]);
  });

  it("finds the run's project entry, its session id in another entry, and its files", () => {
    const h = home({ projects: { [RUN_CWD]: { hasTrustDialogAccepted: true }, [ROOT]: { lastSessionId: SESSION } } });
    touch(h, `projects/${projectSlug(RUN_CWD)}/${SESSION}.jsonl`);
    touch(h, `session-env/${SESSION}/hook-0.sh`);
    const traces = findTraces(h, { sessionId: SESSION, dirs: [RUN_DIR, RUN_CWD] });
    expect(traces).toEqual(
      expect.arrayContaining([
        `~/.claude.json: a project entry for ${RUN_CWD}`,
        `~/.claude.json: names session ${SESSION}`,
        `~/.claude/projects/${projectSlug(RUN_CWD)}`,
        `~/.claude/session-env/${SESSION}`,
      ]),
    );
  });

  // D73: a scratch session wrote memory files into ~/.claude/projects/<its folder's slug>/memory/.
  // The check must find such a file even when nothing else of the run is left, for a folder shaped
  // like a real run's (macOS's /private/var, an underscore Claude Code turns into a dash).
  it("finds a memory file the session wrote under its folder's project, alone", () => {
    const cwd = "/private/var/folders/r4/j5y28vpj6258k4_0kn5f33s00000gn/T/agentvox-e2e-run-Ab/agentvox-e2e-reply-overtaken-IzDRHl/session";
    const dir = cwd.slice(0, -"/session".length);
    const h = home({ projects: {} });
    const slug = "-private-var-folders-r4-j5y28vpj6258k4-0kn5f33s00000gn-T-agentvox-e2e-run-Ab-agentvox-e2e-reply-overtaken-IzDRHl-session";
    expect(projectSlug(cwd)).toBe(slug);
    touch(h, `projects/${slug}/memory/voice-replies-short.md`, "---\nname: x\n---\n");
    const traces = findTraces(h, { sessionId: SESSION, dirs: [dir, cwd] });
    expect(traces).toContain(`~/.claude/projects/${slug}/memory/voice-replies-short.md`);
  });

  it("does not take another project whose slug shares a prefix with the run's for the run's", () => {
    const h = home({ projects: {} });
    touch(h, "projects/-Users-someone-agentvox/x.jsonl");
    expect(findTraces(h, { sessionId: SESSION, dirs: [RUN_DIR] })).toEqual([]);
  });
});

describe("what purge leaves, found by session id", () => {
  it("finds the session's environment, registration and shell snapshot, and nothing of other sessions", () => {
    const h = home({ projects: {} });
    touch(h, `session-env/${SESSION}/hook-0.sh`);
    touch(h, `session-env/${OTHER_SESSION}/hook-0.sh`);
    touch(h, "sessions/4242.json", JSON.stringify({ pid: 4242, sessionId: SESSION }));
    touch(h, "sessions/4242.abc.key", "k");
    touch(h, "sessions/5151.json", JSON.stringify({ pid: 5151, sessionId: OTHER_SESSION }));
    const snapshot = touch(h, "shell-snapshots/snapshot-zsh-1-ab.sh");
    touch(h, "shell-snapshots/snapshot-zsh-2-cd.sh");
    const debugLog = `[DEBUG] Creating snapshot at: ${snapshot}\n[DEBUG] Creating snapshot at: /elsewhere/snapshot.sh\n`;
    expect(leftoversBySession(h, SESSION, debugLog)).toEqual([
      join(h.dir, `session-env/${SESSION}`),
      join(h.dir, "sessions/4242.abc.key"),
      join(h.dir, "sessions/4242.json"),
      snapshot,
    ]);
  });

  it("reads the session's pid from its registration", () => {
    const h = home({ projects: {} });
    touch(h, "sessions/4242.json", JSON.stringify({ pid: 4242, sessionId: SESSION }));
    expect(sessionPid(h, SESSION)).toBe(4242);
    expect(sessionPid(h, OTHER_SESSION)).toBeNull();
  });

  it("removes only paths inside the Claude folder", () => {
    const h = home({ projects: {} });
    const inside = touch(h, `session-env/${SESSION}/hook-0.sh`);
    expect(removeLeftovers(h, [join(h.dir, `session-env/${SESSION}`)])).toEqual([`~/.claude/session-env/${SESSION}`]);
    expect(existsSync(inside)).toBe(false);
    expect(() => removeLeftovers(h, ["/etc/hosts"])).toThrow(/not under/);
  });
});
