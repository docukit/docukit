import type { ModeName } from "../../utils/modes.js";

export type ServerCommands = {
  deleteDoc: (docId: string) => Promise<void>;
  /** Loses the document, as if the server never had it. */
  forgetDoc: (docId: string) => void;
};

declare global {
  /**
   * What the browser commands of `vitest.config.ts` do in the test server of
   * each mode. Set by `globalSetup.ts`, which runs in the same process.
   */
  var __DOCSYNC_SERVERS__: Map<ModeName, ServerCommands> | undefined;
}
