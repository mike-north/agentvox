/**
 * The answer to a yes-or-no question on the band: ✅ to go ahead, ❌ to leave things as they are,
 * side by side and borderless like the band's other controls.
 *
 * It owns only how the two answers are drawn and in which order. The question's words, what each
 * answer does and whether the question is showing stay with the caller, which draws the question
 * beside this and passes the two handlers.
 *
 * Used as a JSX tag, `<ConfirmationButtons Box={Box} Button={Button} onConfirm={...}
 * onCancel={...} />`: the engine's `h` calls a function tag with its props.
 *
 * @see ButtonProps and BoxProps in the engine's types.
 */
import type {
  BoxProps,
  ButtonProps,
  ElementConstructor,
  RenderElement,
  UiPressArgument,
} from "claude-code";

/** The face of the answer that goes ahead. */
export const CONFIRM = "✅";
/** The face of the answer that changes nothing. */
export const CANCEL = "❌";

export interface ConfirmationButtonsProps {
  /** The surface's own Box, from `$.ui.resolve(e)`. */
  readonly Box: ElementConstructor<BoxProps>;
  /** The surface's own Button, from `$.ui.resolve(e)`. */
  readonly Button: ElementConstructor<ButtonProps>;
  /** The pair's address among its siblings; see BoxProps.key. */
  readonly key?: string;
  /** Goes ahead with what the question asks. */
  readonly onConfirm: (e: UiPressArgument) => void;
  /** Answers no: nothing the question named changes. */
  readonly onCancel: (e: UiPressArgument) => void;
}

export function ConfirmationButtons(props: ConfirmationButtonsProps): RenderElement {
  const { Box, Button, key, onConfirm, onCancel } = props;
  return Box({
    ...(key === undefined ? {} : { key }),
    gap: 1,
    children: [
      Button({ key: "confirm", label: CONFIRM, plain: true, onPress: onConfirm }),
      Button({ key: "cancel", label: CANCEL, plain: true, onPress: onCancel }),
    ],
  });
}
