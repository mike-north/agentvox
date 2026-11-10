/**
 * A toggle's state must be visible without a pressed prop: on is drawn bordered and off borderless,
 * on every surface, with nothing else about the control changed.
 *
 * @see ButtonProps in the engine's types: `plain` drops the button's chrome.
 */
import type { ButtonProps, ElementConstructor, RenderElement } from "claude-code";
import { describe, expect, it, vi } from "vitest";

import { ToggleButton } from "./toggle-button";

const press = (): void => undefined;

/** The props the toggle builds its Button with, which say how it would be drawn. */
function drawn(on: boolean, key: string | null = "help"): ButtonProps {
  const Button: ElementConstructor<ButtonProps> = vi.fn(
    (props: ButtonProps) => props as unknown as RenderElement,
  );
  return ToggleButton({
    Button,
    on,
    ...(key === null ? {} : { key }),
    label: "ℹ️",
    onPress: press,
  }) as unknown as ButtonProps;
}

describe("ToggleButton", () => {
  it("draws an on control bordered", () => {
    const props = drawn(true);
    expect(props.plain).toBeUndefined();
    expect(props).toEqual({ key: "help", label: "ℹ️", onPress: press });
  });

  it("draws an off control borderless and otherwise the same", () => {
    expect(drawn(false)).toEqual({ key: "help", label: "ℹ️", plain: true, onPress: press });
  });

  it("never dims either state", () => {
    expect(drawn(true).dimColor).toBeUndefined();
    expect(drawn(false).dimColor).toBeUndefined();
  });

  for (const on of [true, false]) {
    it(`dims the label on request and keeps the ${on ? "bordered" : "borderless"} state`, () => {
      const Button: ElementConstructor<ButtonProps> = vi.fn(
        (props: ButtonProps) => props as unknown as RenderElement,
      );
      const props = ToggleButton({ Button, on, dimColor: true, label: "⣾", onPress: press }) as unknown as ButtonProps;
      expect(props.dimColor).toBe(true);
      expect(props.plain).toBe(on ? undefined : true);
    });
  }

  it("leaves the address to the label when no key is given", () => {
    expect("key" in drawn(true, null)).toBe(false);
  });
});
