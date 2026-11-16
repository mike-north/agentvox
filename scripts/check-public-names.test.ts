/**
 * Tests for the public-names guard: each case plants the maintainer's name in a throwaway tree and
 * expects it refused (or, for a byline field, allowed). The planted name comes from the guard's own
 * constant, so the expectations follow the rule rather than a copy of the value.
 *
 * The rule: public content describes the project in project terms and never says who decided
 * something; only author, owner and copyright fields and generated changelogs carry the name.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findPublicNameProblems,
  FORBIDDEN_NAME,
  PRIVATE_HOME_PATH,
  trackedFiles,
} from "./check-public-names.ts";

const REPO = resolve(import.meta.dirname, "..");
const SCRIPT = resolve(import.meta.dirname, "check-public-names.ts");
const FULL_NAME = `${FORBIDDEN_NAME} North`;

/** A throwaway tree holding `files` (path to text); returns its root. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "vox-public-names-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function problemsIn(files: Record<string, string>): string[] {
  return findPublicNameProblems(tree(files), Object.keys(files));
}

describe("findPublicNameProblems", () => {
  it("refuses a mention in a design doc and names the file and line", () => {
    const problems = problemsIn({
      "docs/plans/plan.md": `# Plan\n\nDecided (${FORBIDDEN_NAME}, 2026-11-02): ship it.\n`,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("docs/plans/plan.md:3:");
    expect(problems[0]).toContain("describe the project in project terms");
  });

  it("refuses a mention in a test comment", () => {
    const problems = problemsIn({
      "packages/server/test/a.test.ts": `// ${FORBIDDEN_NAME}'s log shows it\nit("x", () => {});\n`,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("packages/server/test/a.test.ts:1:");
  });

  it("allows the byline in a package author field", () => {
    expect(
      problemsIn({
        "packages/server/package.json": `{\n  "author": "${FULL_NAME} <michael.l.north@gmail.com>",\n  "name": "x"\n}\n`,
      }),
    ).toEqual([]);
  });

  it("allows the byline in a manifest name field and a license", () => {
    expect(
      problemsIn({
        "agent-plugins/agentvox/.claude-plugin/plugin.json": `{\n  "author": {\n    "name": "${FULL_NAME}"\n  }\n}\n`,
        LICENSE: `MIT License\n\nCopyright (c) 2026 ${FULL_NAME}\n`,
      }),
    ).toEqual([]);
  });

  for (const [path, byline] of [
    ["agent-plugins/agentvox/.plugin/plugin.json", `    "name": "${FULL_NAME}"`],
    ["marketplace.json", `    "name": "${FULL_NAME}"`],
    ["agent-plugins/agentvox/.codex-plugin/plugin.json", `  "author": { "name": "${FULL_NAME}" }`],
  ] as const) {
    it(`allows only the author or owner byline in ${path}`, () => {
      expect(problemsIn({ [path]: `${byline}\n` })).toEqual([]);
      expect(problemsIn({ [path]: `${byline}\n  "description": "${FORBIDDEN_NAME} wanted this"\n` })).toHaveLength(1);
    });
  }

  it("refuses a mention in an allowlisted file outside its allowed field", () => {
    const problems = problemsIn({
      "packages/server/package.json": `{\n  "author": "${FULL_NAME} <michael.l.north@gmail.com>",\n  "description": "${FORBIDDEN_NAME} wanted this"\n}\n`,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("packages/server/package.json:3:");
  });

  it("refuses the byline line shape in a file that is not allowed to carry it", () => {
    expect(problemsIn({ "docs/readme.md": `Copyright (c) 2026 ${FULL_NAME}\n` })).toHaveLength(1);
  });

  it("refuses a mention in a changelog, which has no allowance", () => {
    expect(
      problemsIn({ "packages/server/CHANGELOG.md": `## 0.1.0\n\n- Thanks ${FORBIDDEN_NAME}!\n` }),
    ).toHaveLength(1);
  });

  it("refuses the maintainer's local home path in a doc and in a test", () => {
    const problems = problemsIn({
      "docs/spec.md": `### Components (in \`${PRIVATE_HOME_PATH}/Development/repo\`)\n`,
      "packages/server/test/a.test.ts": `const root = "${PRIVATE_HOME_PATH}/x";\n`,
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("docs/spec.md:1:");
    expect(problems[0]).toContain("repo-relative paths");
  });

  it("allows a generic fixture home path", () => {
    expect(
      problemsIn({ "packages/server/test/a.test.ts": `const home = "/Users/ada";\n` }),
    ).toEqual([]);
  });

  it("does not match a longer word or a lowercase handle", () => {
    expect(
      problemsIn({
        "docs/a.md": `${FORBIDDEN_NAME}ing and github.com/${FORBIDDEN_NAME.toLowerCase()}-north/x\n`,
      }),
    ).toEqual([]);
  });

  it("skips binary files", () => {
    expect(problemsIn({ "img.bin": `\0${FORBIDDEN_NAME}\n` })).toEqual([]);
  });
});

describe("node scripts/check-public-names.ts", () => {
  it("finds nothing on this repository", () => {
    expect(findPublicNameProblems(REPO, trackedFiles(REPO))).toEqual([]);
    const result = spawnSync(process.execPath, [SCRIPT, REPO], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
