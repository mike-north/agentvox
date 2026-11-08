/**
 * A yes-or-no answer is two borderless controls, ✅ then ❌, each wired to its own handler, so the
 * answer that goes ahead can never be pressed by aiming at the one that changes nothing.
 *
 * @see ButtonProps and BoxProps in the engine's types.
 */
import type { BoxProps, ButtonProps, ElementConstructor, RenderElement } from "claude-code";
import { describe, expect, it, vi } from "vitest";

import { CANCEL, CONFIRM, ConfirmationButtons } from "./confirmation-buttons";

const Box: ElementConstructor<BoxProps> = (props) => props as unknown as RenderElement;
const Button: ElementConstructor<ButtonProps> = (props) => props as unknown as RenderElement;

/** The pair as drawn: the Box's props, its two buttons' props in order. */
function drawn(key?: string) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const box = ConfirmationButtons({
    Box,
    Button,
    ...(key === undefined ? {} : { key }),
    onConfirm,
    onCancel,
  }) as unknown as BoxProps & { children: ButtonProps[] };
  return { box, buttons: box.children, onConfirm, onCancel };
}

describe("ConfirmationButtons", () => {
  it("offers ✅ then ❌", () => {
    expect(CONFIRM).toBe("✅");
    expect(CANCEL).toBe("❌");
    expect(drawn().buttons.map((b) => b.label)).toEqual(["✅", "❌"]);
  });

  it("draws both answers borderless", () => {
    expect(drawn().buttons.every((b) => b.plain === true)).toBe(true);
  });

  it("goes ahead only from ✅ and changes nothing only from ❌", () => {
    const { buttons, onConfirm, onCancel } = drawn();
    const [confirm, cancel] = buttons;
    confirm?.onPress?.({} as never);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    cancel?.onPress?.({} as never);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("gives each answer its own address", () => {
    expect(drawn().buttons.map((b) => b.key)).toEqual(["confirm", "cancel"]);
  });

  it("carries the caller's key, and none when not given", () => {
    expect(drawn("answer").box.key).toBe("answer");
    expect("key" in drawn().box).toBe(false);
  });
});
