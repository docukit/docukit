import type { Json, Operations } from "@docukit/docnode";
import { _INTERNAL_encodeOperations as encodeOperations } from "@docukit/docnode/internal";

/** The operations of a transaction as a document records them. */
type Draft = Parameters<typeof encodeOperations>[0];

/**
 * Operations in the legacy format: `[orderedOperations, statePatch]`, with
 * each state value as a string of JSON.
 */
export type LegacyOperations = readonly [
  orderedOperations: readonly Draft[0][number][],
  statePatch: { [id: string]: Record<string, string> },
];

const isLegacy = (
  operations: Operations | LegacyOperations,
): operations is LegacyOperations => typeof operations[0] !== "string";

/**
 * Converts operations in the legacy format (`LegacyOperations`) so that
 * `applyOperations` can apply them. Operations already in the current format
 * are returned as they are.
 */
export function upgradeOperations(
  operations: Operations | LegacyOperations,
): Operations {
  if (!isLegacy(operations)) return operations;
  const [ordered, legacyPatch] = operations;
  const patch: Draft[1] = new Map();
  for (const id in legacyPatch) {
    const state: Record<string, Json> = {};
    patch.set(own(id, "node id"), state);
    for (const key in legacyPatch[id])
      state[own(key, "state key")] = parseJson(legacyPatch[id][key]!);
  }
  return encodeOperations([[...ordered], patch]);
}

/**
 * Throws if `name` is a key that every object has (`__proto__`): as a key
 * of an object, it would not be one of its own.
 */
export function own(name: string, kind: "node id" | "state key") {
  if (name in Object.prototype)
    throw new Error(
      `Invalid ${kind}: '${name}' is a key that every object has.`,
    );
  return name;
}

const parseJson: (text: string) => Json = JSON.parse;
