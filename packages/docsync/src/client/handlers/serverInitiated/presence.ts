import type { DocSyncClient } from "../../index.js";
import { applyPresencePatch } from "../../utils/applyPresencePatch.js";

/** Registers the socket listener for incoming presence updates from the server. */
export function handlePresence<
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({ client }: { client: DocSyncClient<D, S, O> }): void {
  client["_socket"].on("presence", (payload) => {
    const cacheEntry = client["_docsCache"].get(payload.docId);
    if (!cacheEntry || cacheEntry.deleted) return;
    applyPresencePatch(
      client["_clientId"],
      cacheEntry,
      payload.presence as Record<string, unknown>,
    );
  });
}
