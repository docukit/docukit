import type { JsonDoc } from "@docukit/docnode";
import { _INTERNAL_readColumn as readColumn } from "@docukit/docnode/internal";

/**
 * Converts a document that `doc.toJSON()` of DocNode 0.5 saved so that
 * `Doc.fromJSON` of 0.6 loads it. Only the sessions of its node ids are
 * written another way: 0.5 wrote how many characters each one shares with
 * the one before, and 0.6 writes each one whole. Its ids, tree and values
 * stay the same. A document of 0.6 comes back as it is, so it is safe to
 * convert a document twice, or each time it loads. A document of
 * `@docukit/docnode-lexical` needs `fromV05LexicalJson` instead.
 *
 * @throws if the sessions of `json` are written as in 0.5 but are not valid.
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
  const converted = sessionsOf05(sessions);
  // Already of 0.6, or without sessions.
  if (converted === sessions) return json;
  return [
    type,
    state,
    types,
    typeColumn,
    children,
    states,
    values,
    converted,
    ...rest,
  ];
}

const invalid = () =>
  new Error("The document's sessions are not the ones of DocNode 0.5.");

/**
 * The sessions of 0.5 as 0.6 writes them: the column of their lengths, a
 * dot, then the sessions one after the other. Sessions of 0.6 come back as
 * they are.
 */
function sessionsOf05(text: string) {
  if (text === "") return "";
  const comma = text.indexOf(",");
  const dot = text.indexOf(".");
  // The column of lengths has no comma or dot, so the first of the two ends
  // it: a dot in 0.6, a comma in 0.5. A session can have either after it.
  if (dot >= 0 && (comma < 0 || dot < comma)) return text;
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
