/** Browser-only: `vitest/browser` cannot be imported from Node test files. */
import type { Operations } from "@docukit/docnode";
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    /** Defined in vitest.config.ts. */
    deleteServerDoc: (docId: string) => Promise<void>;
    forgetServerDoc: (docId: string) => Promise<void>;
    editServerDocDuringDeletion: (
      docId: string,
      operations: Operations[],
    ) => Promise<void>;
    startDocSyncServer: (storageOf?: number) => Promise<number>;
    restartDocSyncServer: (port: number) => Promise<void>;
    revokeDocSyncUser: (port: number, userId: string) => Promise<void>;
    stopDocSyncServer: (port: number) => Promise<void>;
  }
}

/**
 * A DocSync server only the calling test uses. `restart` closes it and opens
 * a new one on the same port and storage, like a process restart. `storageOf`
 * makes it another process on the database of that server.
 */
export const startOwnServer = async (storageOf?: { port: number }) => {
  const port = await commands.startDocSyncServer(storageOf?.port);
  return {
    port,
    restart: () => commands.restartDocSyncServer(port),
    /** From now on, `authorize` denies this user. */
    revoke: (userId: string) => commands.revokeDocSyncUser(port, userId),
    stop: () => commands.stopDocSyncServer(port),
  };
};

/** Makes the test server lose a doc, as when its copy expires. */
export const forgetServerDoc = (docId: string) =>
  commands.forgetServerDoc(docId);

/**
 * Saves a batch in a doc outside a sync, as an app that edits the folder of the
 * documents it deletes.
 */
export const editServerDocDuringDeletion = (
  docId: string,
  operations: Operations[],
) => commands.editServerDocDuringDeletion(docId, operations);
