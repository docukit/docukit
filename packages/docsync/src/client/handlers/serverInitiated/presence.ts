import type { DocSyncClient } from "../../index.js";
import { applyPresencePatch } from "../../utils/applyPresencePatch.js";

/** Registers the socket listener for incoming presence updates from the server. */
export function handlePresence({ client }: { client: DocSyncClient }): void {
  client["_socket"].on("presence", (payload) => {
    const cacheEntry = client["_docsCache"].get(payload.docId);
    if (!cacheEntry) return;
    applyPresencePatch(
      client["_clientId"],
      cacheEntry,
      payload.presence as Record<string, unknown>,
    );
  });
}
