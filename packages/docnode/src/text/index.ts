import type { StateDefinition } from "../types.js";
import { textEngines } from "../utils.js";
import { engine, type TextState } from "../modes/ordered/text.js";
import { textOf } from "./runs.js";
import type { TextMethods } from "./methods.js";

/**
 * A text: a string whose letters have ids. Each node and key gets its own
 * text the first time it is edited (see `stateOf`).
 */
export function text(): StateDefinition<string, string, TextMethods> {
  const definition: StateDefinition<string, string, TextMethods> = {
    // A stored document keeps a text as its string, and the ids of its
    // letters in another column (see `engine.lettersReader`).
    fromJSON: (json) => (typeof json === "string" ? json : ""),
    toJSON: (value: string | TextState) =>
      typeof value === "string" ? value : textOf(value),
  };
  // The engine of `ordered()`: a mode with texts of its own uses its own.
  textEngines.set(definition, engine);
  return definition;
}

/**
 * Whether `text()` made `definition`.
 *
 * @internal Exported as `_INTERNAL_isText` for `@docukit/compat`.
 */
export const isText = (definition: StateDefinition) =>
  textEngines.has(definition);
