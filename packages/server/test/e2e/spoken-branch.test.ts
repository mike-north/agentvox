/** Branch verdicts require the scratch branch's name in a literal or speakable form. */
import { expect, it } from "vitest";
import { namesBranch } from "../../e2e/harness/spoken-branch.js";

it("recognizes a slash spoken aloud and hyphens rendered as spaces", () => {
  expect(namesBranch("claude slash project thread t7ji6g", "claude/project-thread-t7ji6g")).toBe(true);
  expect(namesBranch("This checkout is on project thread.", "project--thread")).toBe(true);
});

it("recognizes literal branch names in a reply", () => {
  expect(namesBranch("This checkout is on main.", "main")).toBe(true);
  expect(namesBranch("Main.", "main")).toBe(true);
  expect(namesBranch("This checkout is on claude/project-thread-t7ji6g.", "claude/project-thread-t7ji6g")).toBe(true);
});

it("rejects a different branch, including a longer name containing the expected one", () => {
  expect(namesBranch("claude slash project thread t7ji6h", "claude/project-thread-t7ji6g")).toBe(false);
  expect(namesBranch("This checkout is on domain.", "main")).toBe(false);
  expect(namesBranch("This checkout is on main-backup.", "main")).toBe(false);
  expect(namesBranch("This checkout is on feature slash main.", "main")).toBe(false);
  expect(namesBranch("This checkout is on projectthread.", "project-thread")).toBe(false);
  expect(namesBranch("This checkout is on project-thread.", "project--thread")).toBe(false);
});

it("rejects absent or empty replies and an empty expected branch", () => {
  expect(namesBranch("", "main")).toBe(false);
  expect(namesBranch(null, "main")).toBe(false);
  expect(namesBranch("This checkout is on main.", "")).toBe(false);
});
