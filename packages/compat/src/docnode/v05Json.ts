import type { JsonDoc } from "@docukit/docnode";
import { _INTERNAL_readColumn as readColumn } from "@docukit/docnode/internal";

/**
 * Converts a document that `doc.toJSON()` of DocNode 0.5 saved so that
 * `Doc.fromJSON` of 0.6 loads it. Only the sessions of its node ids are
 * written another way: 0.5 wrote how many characters each one shares with
 * the one before, and 0.6 writes each one whole. Its ids, tree and values
 * stay the same. A document of 0.6 throws: convert each stored document
 * once.
 *
 * @throws if the sessions of `json` are not the ones of 0.5.
 *
 * @example
 * ```ts
 * const doc = Doc.fromJSON({ ...config, id }, fromV05Json(stored));
 * ```
 */
export function fromV05Json(json: JsonDoc): JsonDoc {
  if (json.length === 2) return json;
  const [
    type,
    state,
    types,
    typeColumn,
    children,
    states,
    values,
    sessions,
    ...rest
  ] = json;
  return [
    type,
    state,
    types,
    typeColumn,
    children,
    states,
    values,
    sessionsOf05(sessions),
    ...rest,
  ];
}

const invalid = () =>
  new Error("The document's sessions are not the ones of DocNode 0.5.");

/**
 * The sessions of 0.5 as 0.6 writes them: the column of their lengths, a
 * dot, then the sessions one after the other.
 */
function sessionsOf05(text: string) {
  if (text === "") return "";
  const comma = text.indexOf(",");
  if (comma < 1) throw invalid();
  const column = text.slice(0, comma);
  const sessions: string[] = [];
  let previous = "";
  let at = comma + 1;
  for (const total of readColumn(column, text.length - comma)) {
    // How many characters it shares with the one before: digits of 5 bits,
    // the first ones with a bit that says another one follows.
    let shared = 0;
    for (let scale = 1; ; scale *= 32) {
      const digit = at < text.length ? DIGITS.indexOf(text[at]!) : -1;
      at++;
      if (digit < 0 || scale > 32) throw invalid();
      shared += (digit % 32) * scale;
      if (digit < 32) break;
    }
    const end = at + total - shared;
    if (shared > previous.length || end < at || end > text.length)
      throw invalid();
    previous = previous.slice(0, shared) + text.slice(at, end);
    sessions.push(previous);
    at = end;
  }
  if (at !== text.length) throw invalid();
  return `${column}.${sessions.join("")}`;
}

const DIGITS =
  "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
