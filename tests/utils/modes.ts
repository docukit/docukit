import { crdt, ordered } from "@docukit/docnode";

/**
 * The modes by name, for what runs out of the tests, without Vitest: a worker,
 * or the setup of a project. A test uses `testMode()` (see `mode.ts`).
 */
export const modes = { ordered, crdt };

export type ModeName = keyof typeof modes;
