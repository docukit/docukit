import { inject } from "vitest";
import { type ModeName, modes } from "./modes.js";

// Every test runs in the two modes of DocNode: Vitest has a project for each
// (see `vitest.config.ts`). A test takes its mode from `testMode()`, never
// from `ordered()` or `crdt()`.
//
// What makes sense in only one mode says so, and why: with `only()`, or in a
// folder with the name of the mode, as `tests/docnode/crdt`.

declare module "vitest" {
  export interface ProvidedContext {
    mode: ModeName;
  }
}

/** The mode that this run is of. */
export function testMode() {
  const name: ModeName | undefined = inject("mode");
  if (!name)
    throw new Error("No mode: take this file out of WITHOUT_MODE (Vitest).");
  return modes[name]();
}

/** Whether this run is of `crdt()`, for what each mode gives different. */
export const isCrdt = () => inject("mode") === "crdt";

/**
 * Whether this run is of `mode`, to skip a test in the other one:
 * `test.runIf(only("ordered", "why crdt() does not do it"))`.
 */
export const only = (mode: ModeName, _why: string) => inject("mode") === mode;

/** Whether this run has `nodeIdGenerator`s that write ids of their own form. */
export const customIds = only(
  "ordered",
  "in crdt() node ids must be of the form session.clock",
);

/** Whether this run applies rows written by hand, that crdt() does not have. */
export const rowsOfOrdered = only(
  "ordered",
  "crdt() writes other rows: see `crdt/batches`",
);

/** The result of this run's mode, where the two modes give different ones. */
export const byMode = <T>(results: Record<ModeName, T>) =>
  results[inject("mode")];
