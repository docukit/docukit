import type { Operations } from "@docukit/docnode";
import type { ModeName } from "../../utils/modes.js";

export type ServerCommands = {
  deleteDoc: (docId: string) => Promise<void>;
  /** Loses the document, as if the server never had it. */
  forgetDoc: (docId: string) => void;
  /**
   * Deletes another document, and saves these operations in `docId` while at
   * it, as an app does in `prepareDeletion`.
   */
  editDuringDeletion: (
    docId: string,
    operations: Operations[],
  ) => Promise<void>;
  /**
   * Servers that one test starts for itself. A restart keeps the storage, like
   * a server process that restarts on top of the same database.
   */
  ownServers: {
    /** With the storage of the server on port `storageOf`, if given. */
    start: (storageOf?: number) => Promise<number>;
    restart: (port: number) => Promise<void>;
    /** From now on, `authorize` denies this user. */
    revoke: (port: number, userId: string) => void;
    stop: (port: number) => Promise<void>;
  };
};

declare global {
  /**
   * What the browser commands of `vitest.config.ts` do in the test server of
   * each mode. Set by `globalSetup.ts`, which runs in the same process.
   */
  var __DOCSYNC_SERVERS__: Map<ModeName, ServerCommands> | undefined;
}
