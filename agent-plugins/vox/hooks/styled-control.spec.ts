/**
 * A styling rejection must not erase a functioning band control. Only the known synchronous
 * unsupported Button-child error for that control permits its childless fallback; other errors
 * and all press behavior remain outside this compatibility boundary.
 *
 * @see the accepted E5 plain Hang up fallback decision (2026-11-07)
 * @see Claude Code 2.1.285 JSX Button constructor: one string child or no children.
 */
import { describe, expect, it, vi } from "vitest";

import { styleCompatibleControl } from "./styled-control";

/** The exact construction rejection emitted by the supported older engine. */
function unsupportedChild(key: string): Error {
  return new Error(`JSX element <Button key="${key}"> takes one string child, its label, or none`);
}

describe("styled band control construction", () => {
  it("preserves the accepted styled control without constructing a fallback", () => {
    const styled = { label: "🛑 Hang up", color: "red" };
    const plain = vi.fn(() => ({ label: "🛑 Hang up", color: "default" }));
    expect(styleCompatibleControl("hang-up", () => styled, plain)).toBe(styled);
    expect(plain).not.toHaveBeenCalled();
  });

  for (const key of ["hang-up", "page", "mute"]) {
    it(`uses the same childless fallback for the known ${key} styling rejection`, () => {
      const plain = { label: key === "hang-up" ? "🛑 Hang up" : key };
      const styled = vi.fn(() => {
        throw unsupportedChild(key);
      });
      const fallback = vi.fn(() => plain);
      expect(styleCompatibleControl(key, styled, fallback)).toBe(plain);
      expect(styled).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledTimes(1);
    });
  }

  for (const [name, failure] of [
    ["unexpected construction error", new Error("out of memory")],
    ["another control's child rejection", unsupportedChild("other")],
    ["similar error text", new Error(`${unsupportedChild("hang-up").message}.`)],
    ["non-Error payload", { message: unsupportedChild("hang-up").message }],
    ["different error kind", new TypeError(unsupportedChild("hang-up").message)],
  ] as const) {
    it(`propagates ${name} without hiding the failure`, () => {
      const fallback = vi.fn(() => "plain");
      let caught: unknown;
      try {
        styleCompatibleControl(
          "hang-up",
          () => {
            throw failure;
          },
          fallback,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(fallback).not.toHaveBeenCalled();
    });
  }

  it("propagates fallback construction failures", () => {
    const failure = new Error("plain control failed");
    expect(() =>
      styleCompatibleControl(
        "page",
        () => {
          throw unsupportedChild("page");
        },
        () => {
          throw failure;
        },
      ),
    ).toThrow(failure);
  });

  it("does not wrap or suppress control action errors", () => {
    const failure = unsupportedChild("page");
    const onPress = () => {
      throw failure;
    };
    const control = styleCompatibleControl(
      "page",
      () => ({ onPress }),
      () => ({ onPress }),
    );
    expect(control.onPress).toBe(onPress);
    expect(control.onPress).toThrow(failure);
  });
});
