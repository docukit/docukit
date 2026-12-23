import type { DocSyncClient } from "../../index.js";
import { handleSync } from "../clientInitiated/sync/sync.js";

export function handleDirty({ client }: { client: DocSyncClient }): void {
  client["_socket"].on("dirty", (payload) => {
    void handleSync(client, payload.docId);
  });
}
