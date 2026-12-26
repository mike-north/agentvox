/**
 * Every third-party action in the repository's workflows is pinned to a full commit SHA.
 *
 * A tag such as `actions/checkout@v7` can be moved by whoever controls the action's repository,
 * and the release workflow holds `id-token: write`, so a moved tag could publish the package.
 * The guard fails on any `uses:` that does not name a 40-hex commit.
 *
 * @see https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions#using-third-party-actions
 * @see https://yaml.org/spec/1.2.2/#62-separation-spaces
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findUnpinnedActions } from "./check-pinned-actions.ts";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const ROOT = resolve(import.meta.dirname, "..");

describe("findUnpinnedActions", () => {
  it("flags an action referenced by a version tag (unpinned uses: fixture)", () => {
    const yaml = `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v7\n`;
    expect(findUnpinnedActions("ci.yml", yaml)).toEqual([
      { file: "ci.yml", line: 4, uses: "actions/checkout@v7" },
    ]);
  });

  it("flags a branch ref, a short SHA and a missing ref", () => {
    const yaml = ["      - uses: a/b@main", "      - uses: a/c@3d3c42e", "      - uses: a/d"].join(
      "\n",
    );
    expect(findUnpinnedActions("x.yml", yaml).map((v) => v.uses)).toEqual([
      "a/b@main",
      "a/c@3d3c42e",
      "a/d",
    ]);
  });

  it("flags a pinned-looking action in a subdirectory only when the ref is not a SHA", () => {
    const yaml = `      - uses: changesets/action/publish@v2\n      - uses: changesets/action/pack@${SHA} # v2.1.2\n`;
    expect(findUnpinnedActions("r.yml", yaml).map((v) => v.uses)).toEqual([
      "changesets/action/publish@v2",
    ]);
  });

  it("flags an unpinned action written as a flow mapping", () => {
    const yaml = [
      "      - {uses: actions/checkout@v7}",
      "      - { name: Setup, uses: 'actions/setup-node@v7', with: { node-version: 24 } }",
      `      - { uses: actions/checkout@${SHA} }`,
    ].join("\n");
    expect(findUnpinnedActions("ci.yml", yaml).map((v) => [v.line, v.uses])).toEqual([
      [1, "actions/checkout@v7"],
      [2, "actions/setup-node@v7"],
    ]);
  });

  it("checks tags and full SHAs when block and flow uses keys have whitespace before the colon", () => {
    const yaml = [
      "      - uses : actions/checkout@v7",
      `      - uses : actions/checkout@${SHA}`,
      "      - {name: Setup, 'uses'\t: 'actions/setup-node@v7'}",
      `      - {name: Setup, 'uses'\t: 'actions/setup-node@${SHA}'}`,
      '      - {"uses"  : "actions/checkout@v7"}',
      `      - {"uses"  : "actions/checkout@${SHA}"}`,
    ].join("\n");
    expect(findUnpinnedActions("ci.yml", yaml)).toEqual([
      { file: "ci.yml", line: 1, uses: "actions/checkout@v7" },
      { file: "ci.yml", line: 3, uses: "actions/setup-node@v7" },
      { file: "ci.yml", line: 5, uses: "actions/checkout@v7" },
    ]);
  });

  it("fails closed on an anchor or folded scalar value by reporting it as written", () => {
    const yaml = ["      - uses: &pin actions/checkout@v7", "      - uses: >-"].join("\n");
    expect(findUnpinnedActions("ci.yml", yaml).map((v) => v.uses)).toEqual([
      "&pin actions/checkout@v7",
      ">-",
    ]);
  });

  it("accepts a full commit SHA with a trailing version comment", () => {
    expect(
      findUnpinnedActions("ci.yml", `      - uses: actions/checkout@${SHA} # v7.0.1\n`),
    ).toEqual([]);
  });

  it("accepts quoted uses values and ignores local actions, docker images and comments", () => {
    const yaml = [
      `      - uses: "actions/checkout@${SHA}"`,
      "      - uses: ./.github/actions/local",
      "      - uses: docker://alpine:3.20",
      "      # uses: actions/checkout@v7",
    ].join("\n");
    expect(findUnpinnedActions("ci.yml", yaml)).toEqual([]);
  });
});

describe("the repository's workflows", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("have no unpinned third-party action", async () => {
    const { scanWorkflows } = await import("./check-pinned-actions.ts");
    expect(await scanWorkflows(ROOT)).toEqual([]);
  });

  it("scanWorkflows reports an unpinned action in a fixture tree", async () => {
    const { scanWorkflows } = await import("./check-pinned-actions.ts");
    const root = mkdtempSync(join(tmpdir(), "pinned-actions-"));
    dirs.push(root);
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(root, ".github", "workflows", "bad.yml"),
      "      - uses: actions/checkout@v7\n",
    );
    const found = await scanWorkflows(root);
    expect(found).toHaveLength(1);
    expect(found[0]?.uses).toBe("actions/checkout@v7");
  });
});
