/**
 * The sandbox advice is written in several places that must not drift apart: `bin/vox`'s message,
 * the doctor line, the configuration guide, the server README and the voice-etiquette skill. The code constants are pinned by
 * their own tests; this one pins the prose copies to the same exclusion patterns and allow rules.
 *
 * Expected text is written by hand from the recommended settings, not read from the code.
 *
 * @see https://code.claude.com/docs/en/sandboxing
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const COPIES = [
  ["the configuration guide", "../../../../docs/configuration.md", ["vox say *", "vox ring", "vox doctor", "vox ready"], ["Bash(vox say:*)", "Bash(vox ring)", "Bash(vox ready:*)"]],
  ["the server README", "../../README.md", ["vox say *", "vox doctor", "vox ready"], ["Bash(vox say:*)", "Bash(vox ready:*)"]],
] as const;

describe("sandbox advice in the docs", () => {
  it.each(COPIES)(
    "%s recommends narrowly scoped exclusions and permission rules",
    (_name, path, excludedCommands, allow) => {
      const text = read(path);
      const examples: unknown[] = [...text.matchAll(/```json\n([\s\S]*?)\n```/gu)]
        .map((match) => JSON.parse(match[1] ?? "null") as unknown);
      expect(examples).toContainEqual({ sandbox: { excludedCommands }, permissions: { allow } });
      expect(text).not.toContain('"vox *"');
      expect(text).toContain("~/.claude/settings.json");
    },
  );

  it("uses the same ready permission in the root README", () => {
    expect(read("../../../../README.md")).toContain("`Bash(vox ready:*)`");
  });

  it("the voice-etiquette skill names the exclusion pattern and the bare-command limit", () => {
    const text = read("../../../../agent-plugins/agentvox/skills/voice-etiquette/SKILL.md");

    expect(text).toContain("`vox say *`");
    expect(text).toMatch(/matches only a single command that\s+begins with `vox`/);
    expect(text).not.toContain("`vox *`");
  });

  it("keeps vox stop out of the recommended exclusion and allow rules, and out of bin/vox's constant", () => {
    for (const path of [
      "../../../../README.md",
      "../../../../docs/configuration.md",
      "../../README.md",
      "../../bin/vox",
    ]) {
      const text = read(path);
      expect(text).not.toContain('"vox stop');
      expect(text).not.toContain("Bash(vox stop");
    }
  });
});
