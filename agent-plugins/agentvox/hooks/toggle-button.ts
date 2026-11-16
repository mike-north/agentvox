/**
 * A band control with two states, on and off, drawn so the state shows at a glance.
 *
 * The engine's Button has no pressed or selected state, so this composes one from the chrome it
 * does have: an on control is a bordered button (the desktop's native button, the terminal's
 * `[ label ]`) and an off one is borderless. It owns only how the state is drawn: what the press
 * does and what the state means stay with the caller, which passes the state in and flips it in
 * `onPress`.
 *
 * Used as a JSX tag, `<ToggleButton Button={Button} on={open} ... />`: the engine's `h` calls a
 * function tag with its props.
 *
 * @see ButtonProps in the engine's types (`plain`), which draws the two states.
 */
import type { ButtonProps, ElementConstructor, RenderElement, UiPressArgument } from "claude-code";

export interface ToggleButtonProps {
  /** The surface's own Button, from `$.ui.resolve(e)`. */
  readonly Button: ElementConstructor<ButtonProps>;
  /** Whether the control is on now. */
  readonly on: boolean;
  /** The control's address; see ButtonProps.key. */
  readonly key?: string;
  /** Draws the label dim, as ButtonProps.dimColor, whatever the state. */
  readonly dimColor?: boolean;
  /** The text or glyph drawn on the control. */
  readonly label: string;
  readonly onPress: (e: UiPressArgument) => void;
}

export function ToggleButton(props: ToggleButtonProps): RenderElement {
  const { Button, on, dimColor = false, key, label, onPress } = props;
  return Button({
    ...(key === undefined ? {} : { key }),
    label,
    ...(on ? {} : { plain: true }),
    ...(dimColor ? { dimColor: true } : {}),
    onPress,
  });
}
