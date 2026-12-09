/**
 * `doctor`'s configuration lines: where Agent Vox reads its settings from, and a warning when a
 * project's `.env` holds Agent Vox settings that are no longer read. Both agent surfaces share one
 * inspector, so the lines are tested through it. The warning names the file and the setting names,
 * never a value.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectBridge } from "../../src/doctor-command.js";
import { readPackageVersion } from "../../src/package-version.js";

const STATE_BASE = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
};

let missing: string[] = [];
let remoteLinks: boolean;

const fakeFetch: typeof fetch = (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith("/api/phone-link-readiness")) {
    return Promise.resolve(Response.json({ credentials: null, lastMintFailure: null }));
  }
  const body = url.endsWith("/api/health")
    ? { ok: true, version: readPackageVersion() }
    : { run: "r1", rev: 1, state: { ...STATE_BASE, features: { remoteLinks, voice: { missing } } }, answers: [] };
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
};

let root: string;
let project: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vox-doctor-config-"));
  project = join(root, "project");
  home = join(root, "home");
  missing = [];
  remoteLinks = false;
  mkdirSync(project);
  mkdirSync(join(home, ".agentvox"), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function report(): Promise<string> {
  const outcome = await inspectBridge(7331, fakeFetch, { cwd: project, home });
  if (!outcome.ok) throw new Error(outcome.message);
  return outcome.report;
}

describe("doctor configuration lines", () => {
  it("gives R2 single-writer and lifecycle advice when the object-only token cannot read bucket settings", async () => {
    remoteLinks = true;
    vi.stubEnv("AWS_PROFILE", undefined);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "fake-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret");
    const storage = vi.spyOn(NodeHttpHandler.prototype, "handle").mockImplementation(() => Promise.resolve({
      response: {
        statusCode: 403,
        headers: {},
        body: Readable.from([Buffer.from("<Error><Code>AccessDenied</Code><Message>private-test-bucket</Message></Error>")]),
      },
    }));
    const result = await inspectBridge(47991, fakeFetch, { cwd: project, home }, {
      VOX_MAILBOX_BUCKET: "private-test-bucket",
      VOX_MAILBOX_ENDPOINT: "https://fake-account.r2.cloudflarestorage.com",
      AWS_REGION: "auto",
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.report.split("\n").filter((line) => line.startsWith("Phone link bucket"))).toEqual([
      "Phone link bucket versioning: this storage does not keep object versions, so phone pages are not pinned; keep the bucket to a single writer (docs/phone-link.md)",
      "Phone link bucket lifecycle rules: the storage token cannot read bucket settings. This is expected for an object-only token scoped to this bucket. If phone links also fail, check that the token is scoped to the configured bucket. Run npx wrangler r2 bucket lifecycle list <bucket> with bucket administration access to see the rules.",
    ]);
    expect(storage.mock.calls.map(([request]) => Object.keys(request.query))).toEqual([["lifecycle"]]);
    expect(result.report).not.toContain("private-test-bucket");
  });

  it("says where the keys go, and that the file is missing when it is, when the bridge lacks them", async () => {
    missing = ["OPENAI_API_KEY", "OPENAI_PROJECT_ID"];
    expect(await report()).toContain(
      "Settings: the bridge lacks OPENAI_API_KEY and OPENAI_PROJECT_ID; put them in ~/.agentvox/.env (not found) or in the shell",
    );
  });

  it("says the file is present when it is", async () => {
    missing = ["OPENAI_PROJECT_ID"];
    writeFileSync(join(home, ".agentvox", ".env"), "OPENAI_API_KEY=sk-fake\n", { mode: 0o600 });
    const text = await report();
    expect(text).toContain("Settings: the bridge lacks OPENAI_PROJECT_ID; put it in ~/.agentvox/.env (found) or in the shell");
    expect(text).not.toContain("sk-fake");
  });

  it("adds no configuration line when the bridge has what a call needs", async () => {
    expect(await report()).not.toContain("Settings:");
  });

  // Regression: keys kept in a project `.env` stopped working with no word about why.
  it("flags a project .env that holds Agent Vox settings, naming the file and the settings but no value", async () => {
    writeFileSync(
      join(project, ".env"),
      "OPENAI_API_KEY=sk-fake-secret\nOPENAI_PROJECT_ID=proj-fake\nOTHER=1\n",
    );
    const text = await report();
    expect(text).toContain(
      `Note: ${join(project, ".env")} holds OPENAI_API_KEY, OPENAI_PROJECT_ID, which Agent Vox no longer reads from a project; move them to ~/.agentvox/.env`,
    );
    expect(text).not.toContain("sk-fake-secret");
    expect(text).not.toContain("proj-fake");
  });

  it("stays quiet about a project .env that holds nothing of Agent Vox's", async () => {
    writeFileSync(join(project, ".env"), "DATABASE_URL=postgres://x\n");
    expect(await report()).not.toContain("Note: ");
  });

  it.each(["regular", "linked"])("warns about readable %s settings without promising startup will fix them", async (kind) => {
    const file = join(home, ".agentvox", ".env");
    const target = kind === "linked" ? join(root, "dotfiles.env") : file;
    writeFileSync(target, "OPENAI_API_KEY=sk-fake\n");
    chmodSync(target, 0o644);
    if (kind === "linked") symlinkSync(target, file);

    const text = await report();
    expect(text).toContain("Note: ~/.agentvox/.env can be read by other users. Restrict access and treat its keys as seen.");
    expect(text).not.toContain("sk-fake");
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  // Regression: with no bridge running (the usual state after an upgrade moved the keys), doctor
  // answered only "not running" and said nothing about the project .env that is now ignored.
  describe("when no bridge answers", () => {
    const down: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));

    it("still points out an ignored project .env, with the reason there is no report", async () => {
      writeFileSync(join(project, ".env"), "OPENAI_API_KEY=sk-fake-secret\n");
      const outcome = await inspectBridge(7331, down, { cwd: project, home });
      expect(outcome.ok).toBe(false);
      const message = outcome.ok ? "" : outcome.message;
      expect(message).toContain("Agent Vox is not running on port 7331");
      expect(message).toContain(
        `Note: ${join(project, ".env")} holds OPENAI_API_KEY, which Agent Vox no longer reads from a project; move them to ~/.agentvox/.env`,
      );
      expect(message).not.toContain("sk-fake-secret");
    });

    it("adds nothing when there is nothing to point out", async () => {
      const outcome = await inspectBridge(7331, down, { cwd: project, home });
      expect(outcome).toEqual({ ok: false, message: "Agent Vox is not running on port 7331; start it with /agentvox:vox" });
    });
  });
});
