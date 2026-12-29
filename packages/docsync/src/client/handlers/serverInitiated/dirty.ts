import type { DocSyncClient } from "../../index.js";
import { restartDocStream } from "../../utils/docStream.js";
import { handleSync } from "../clientInitiated/sync/sync.js";

export function handleDirty<
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({ client }: { client: DocSyncClient<D, S, O> }): void {
  client["_socket"].on("dirty", ({ docId }) => {
    // The batches it missed have clocks of their own, so the ones pushed from
    // here on cannot be numbered by counting: subscribe again.
    if (client["_docsCache"].get(docId)?.stream) {
      restartDocStream(client, docId);
    } else {
      void handleSync(client, docId);
    }
  });
}
