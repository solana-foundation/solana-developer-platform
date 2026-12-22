import type { KeyboardEvent } from "react";

/**
 * Whether an input method is using this key to write a word, as Japanese and Chinese keyboards do:
 * its arrows choose a spelling and its Enter accepts one, so neither is meant for the list under the
 * field. Safari can end the word before it sends that Enter, which then carries only the code 229.
 *
 * @param event - A key pressed in a text field.
 * @returns True while the key belongs to the input method.
 */
export function isComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}
