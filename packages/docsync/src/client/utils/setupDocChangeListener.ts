import type { Doc } from "@docukit/docnode";
import type { DocSyncClient } from "../index.js";
import { flushPresenceDebounce } from "../handlers/clientInitiated/presence.js";
import { getOwnPresencePatch } from "./getOwnPresencePatch.js";
import { markLocalDocChanged } from "./localDocVersion.js";

// Workers have no editor selection to wait for and may not have animation frames.
const afterSelectionUpdate =
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame
    : queueMicrotask;

export function setupDocChangeListener(
  client: DocSyncClient,
  args: { doc: Doc; docId: string },
): void {
  const { doc, docId } = args;

  doc.onChange(({ flags, operations }) => {
    const changeOrigin = client["_changeOrigin"];

    client["_events"].emit("change", {
      docId,
      origin: changeOrigin,
      operation: operations,
    });

    if (changeOrigin !== "network") {
      markLocalDocChanged(client, docId);
    }

    if (changeOrigin !== "local") {
      const timeoutBeforeChange =
        client["_presenceDebounceState"].get(docId)?.timeout;
      queueMicrotask(() =>
        flushPresenceDebounce(client, docId, { timeoutBeforeChange }),
      );
      return;
    }

    void client.onLocalOperations({ docId, operations: [operations] });

    // Defer BC send so Lexical can update selection first; then the presence we
    // include is the new cursor. Two frames so setPresence (from selection change) has run.
    afterSelectionUpdate(() => {
      afterSelectionUpdate(() => {
        client["_bcHelper"]?.broadcast({
          type: "OPERATIONS",
          source: "local-broadcast",
          operations,
          docId,
          flags: flags.skipUndo ? { skipUndo: true } : {},
          presence: getOwnPresencePatch(client, docId),
        });
      });
    });
  });
}
