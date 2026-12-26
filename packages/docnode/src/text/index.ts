import type { StateDefinition } from "../types.js";
import type { TextState } from "../modes/ordered/text.js";
import { textKits } from "../utils.js";
import { Letters, textOf } from "./runs.js";
import { TextMethods } from "./methods.js";
import { TextTree } from "./tree.js";

/**
 * What a mode needs of texts that is big: `text()` gives it to the mode of
 * each document (see `ModeEngine.text`), so that an app without texts does
 * not bundle it, and one with texts bundles only the texts of its mode.
 */
const kit = { Letters, TextMethods, TextTree };
export type TextKit = typeof kit;

/**
 * A text: a string whose letters have ids. Each node and key gets its own
 * text the first time it is edited (see `stateOf`).
 */
export function text(): StateDefinition<string, string, TextMethods> {
  const definition: StateDefinition<string, string, TextMethods> = {
    // A stored document keeps a text as its string, and the ids of its
    // letters in another column (see `TextEngine`).
    fromJSON: (json) => (typeof json === "string" ? json : ""),
    toJSON: (value: string | TextState) =>
      typeof value === "string" ? value : textOf(value),
  };
  textKits.set(definition, kit);
  return definition;
}

/**
 * Whether `text()` made `definition`.
 *
 * @internal Exported as `_INTERNAL_isText` for `@docukit/compat`.
 */
export const isText = (definition: StateDefinition) => textKits.has(definition);
