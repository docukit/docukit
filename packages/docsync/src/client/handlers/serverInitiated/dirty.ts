import type { DocSyncClient } from "../../index.js";
import { restartDocStream } from "../../utils/docStream.js";

export function handleDirty<
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({ client }: { client: DocSyncClient<D, S, O> }): void {
  client["_socket"].on("dirty", ({ docId }) => {
    const cacheEntry = client["_docsCache"].get(docId);
    if (!cacheEntry) return;
    cacheEntry.dirtyCount = (cacheEntry.dirtyCount ?? 0) + 1;
    // The batches it missed have clocks of their own, so the ones pushed from
    // here on cannot be numbered by counting: subscribe again.
    restartDocStream(client, docId);
  });
}
