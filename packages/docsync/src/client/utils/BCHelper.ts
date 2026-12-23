import type { DocSyncClient } from "../index.js";
import { receiveDeletion } from "../handlers/serverInitiated/deleted.js";
import { applyPresencePatch } from "./applyPresencePatch.js";
import { getOwnPresencePatch } from "./getOwnPresencePatch.js";

type BroadcastSource = "network" | "local-broadcast";

type BroadcastMessage<O> =
  | {
      type: "OPERATIONS";
      source: BroadcastSource;
      operations: O;
      docId: string;
      flags: { skipUndo?: boolean };
      presence: Record<string, unknown>;
    }
  | { type: "PRESENCE"; docId: string; presence: Record<string, unknown> }
  | { type: "DELETION_CHANGED"; docId: string }
  | { type: "PRESENCE_REQUEST"; docId: string };

export class BCHelper<
  D extends object,
  S extends object,
  O extends object = object,
> {
  private _channel: BroadcastChannel;
  private _closed = false;

  constructor(client: DocSyncClient<D, S, O>, userId: string) {
    // Tabs of another DocSync version use another channel, so they never
    // exchange operations of another format. Not `docsync:`: 0.4 named its
    // channels `docsync:${userId}`, and a user id can start with `v3:`.
    const channelName = `docsync/v${client["_version"]}:${userId}`;
    this._channel = new BroadcastChannel(channelName);
    this._channel.onmessage = (ev: MessageEvent<BroadcastMessage<O>>) => {
      const msg = ev.data;
      if (client["_docsCache"].get(msg.docId)?.deleted) return;
      if (msg.type === "DELETION_CHANGED") {
        // A broadcast is only a hint. Verify the marker in this account's store.
        const docId = msg.docId;
        void client.getDeletion({ docId }).then(
          (record) => {
            if (record?.status === "deleted")
              return receiveDeletion(client, docId);
          },
          (error: Error) =>
            client["_events"].emit("deletion", {
              docId,
              status: "error",
              error,
            }),
        );
        return;
      }
      if (msg.type === "OPERATIONS") {
        const { docId, flags, operations, presence, source } = msg;
        // Operations from another tab landed while a sync was in flight; that
        // sync goes again when it finishes so the server sees them too.
        const runningSync = client["_syncQueue"].get(docId);
        if (runningSync) runningSync.rerun = true;
        void this._applyOperations(client, operations, docId, source, flags);
        const cacheEntry = client["_docsCache"].get(docId);
        if (cacheEntry)
          applyPresencePatch(client["_clientId"], cacheEntry, presence);
        return;
      }
      if (msg.type === "PRESENCE") {
        const { docId, presence } = msg;
        const cacheEntry = client["_docsCache"].get(docId);
        if (!cacheEntry) return;
        applyPresencePatch(client["_clientId"], cacheEntry, presence);
      }
      if (msg.type === "PRESENCE_REQUEST") {
        const { docId } = msg;
        const cacheEntry = client["_docsCache"].get(docId);
        if (!cacheEntry?.refCount) return;
        const presence = getOwnPresencePatch(client, docId);
        if (Object.keys(presence).length > 0) {
          this.broadcast({ type: "PRESENCE", docId, presence });
        }
      }
    };
  }

  private async _applyOperations(
    client: DocSyncClient<D, S, O>,
    operations: O,
    docId: string,
    source: BroadcastSource,
    flags: { skipUndo?: boolean },
  ): Promise<void> {
    const cacheEntry = client["_docsCache"].get(docId);
    if (!cacheEntry) return;
    const doc = await cacheEntry.promisedDoc;
    if (!doc || cacheEntry.deleted) return;
    client["_applyOperationsFrom"](
      source,
      doc,
      operations,
      // Incoming changes belong to another tab, even for the same user.
      { ...flags, skipUndo: true },
    );
  }

  broadcast(message: BroadcastMessage<O>): void {
    if (this._closed) return;
    this._channel.postMessage(message);
  }

  /** Close the underlying channel (e.g. for test cleanup). */
  close(): void {
    this._closed = true;
    this._channel.close();
  }
}
