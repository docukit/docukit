import type {
  LiveSyncData,
  TransactionFlags,
} from "../../../../shared/types.js";
import type { DocSyncClient } from "../../../index.js";
import type { ClientProvider, OperationsBatch } from "../../../types.js";
import { receiveDeletion } from "../../serverInitiated/deleted.js";
import { getLocalDocVersion } from "../../../utils/localDocVersion.js";
import {
  type StoredDoc,
  deserializeStoredDoc,
  readStoredClock,
  readStoredDoc,
  saveSnapshot,
} from "../../../utils/storedDoc.js";

export type ReconcileSyncResult<D extends object, O extends object> =
  | { type: "none" }
  | { type: "replaceDoc"; doc: D }
  | { type: "applyServerOperations"; operations: O[] };

type PreparedSyncReconciliation<D extends object, O extends object> = {
  didConsolidate: boolean;
  shouldReplaceDoc: boolean;
  pendingProviderOperations: O[];
  replacementDoc?: D;
  serverOperations: O[];
};

function applyOperations<D extends object, S extends object, O extends object>(
  client: DocSyncClient<D, S, O>,
  doc: D,
  operations: O[],
  flags?: TransactionFlags,
): void {
  for (const op of operations) {
    client["_docBinding"].applyOperations(doc, op, flags);
  }
}

/**
 * Performs the asynchronous provider transaction and prepares a possible
 * replacement. The live in-memory document is intentionally left untouched.
 */
export async function prepareSyncReconciliation<
  D extends object,
  S extends object,
  O extends object,
>(
  client: DocSyncClient<D, S, O>,
  args: {
    provider: ClientProvider<S, O>;
    docId: string;
    operationsBatches: OperationsBatch<O>[];
    localOperations: O[];
    /** The stored copy the request was made from. */
    requested: StoredDoc<S, O> | undefined;
    data: LiveSyncData<S, O>;
    isCurrent: () => boolean;
  },
): Promise<PreparedSyncReconciliation<D, O>> {
  const {
    provider,
    docId,
    operationsBatches,
    localOperations,
    requested,
    data,
    isCurrent,
  } = args;
  const hasServerSnapshot = data.serializedDoc !== null;
  let didConsolidate = false;
  let pendingProviderOperations: O[] = [];
  let replacementDoc: D | undefined;

  const acknowledgedIds = new Set(operationsBatches.map((batch) => batch.id));

  const blocked = await provider.transaction("readwrite", async (ctx) => {
    if (!isCurrent()) return;
    if (await ctx.isDeleted({ docId })) return "deleted";
    const stored = await readStoredDoc(ctx, docId);
    if (!isCurrent()) return;
    // Another tab stored server batches since the request, this whole response
    // among them: the operations it acknowledges are in the copy already.
    if (
      requested !== undefined &&
      stored !== undefined &&
      stored.clock > requested.clock &&
      stored.clock >= data.clock
    ) {
      if (acknowledgedIds.size > 0)
        await ctx.deleteOperations({ docId, ids: [...acknowledgedIds] });
      return;
    }
    // A newer sync already updated IndexedDB; this response must not rewind it.
    if (stored !== undefined && stored.clock > data.clock) {
      return;
    }
    if (
      stored !== undefined &&
      stored.clock >= data.clock &&
      localOperations.length === 0 &&
      data.operations.length > 0
    ) {
      return;
    }

    if (
      !hasServerSnapshot &&
      stored !== undefined &&
      stored.clock >= data.clock &&
      data.operations.length === 0 &&
      localOperations.length === 0
    ) {
      return;
    }

    const currentOperationsBatches = await ctx.getOperations({ docId });
    if (!isCurrent()) return;
    // Anything the request did not carry stays pending, whoever wrote it. The
    // batches are identified rather than counted because another tab or worker
    // may have appended to, or consolidated, this same store in the meantime.
    pendingProviderOperations = currentOperationsBatches
      .filter((batch) => !acknowledgedIds.has(batch.id))
      .flatMap((batch) => batch.operations);

    // The subscription folds what is stored into one snapshot: it runs once
    // per load or reconnect, and its response may hold many batches.
    let doc: D;
    if (data.serializedDoc !== null) {
      doc = client["_docBinding"].deserialize(data.serializedDoc, docId);
    } else if (stored) {
      // The response follows the copy the request was made from. If another
      // tab stored the first of its batches since, they would be applied
      // twice on the current one.
      doc = deserializeStoredDoc(client, docId, requested ?? stored);
    } else return;
    applyOperations(client, doc, data.operations, { skipUndo: true });
    applyOperations(client, doc, localOperations, { skipUndo: true });
    const serializedDoc = client["_docBinding"].serialize(doc);

    // Only the clock: the stored doc would read every stored batch again.
    const recheckStored = await readStoredClock(ctx, docId);
    if (!isCurrent()) return;
    if (stored !== undefined && recheckStored?.clock !== stored.clock) return;
    if (stored === undefined && recheckStored !== undefined) return;

    // Once the snapshot write starts, finish the matching operation cleanup in
    // this transaction even if the connection changes. Returning between the
    // two writes could commit a snapshot that already contains the operations
    // while leaving those same operations queued to be applied a second time.
    await saveSnapshot(ctx, { docId, serializedDoc, clock: data.clock });
    if (acknowledgedIds.size > 0) {
      await ctx.deleteOperations({ docId, ids: [...acknowledgedIds] });
    }
    replacementDoc = doc;
    didConsolidate = true;
  });

  if (blocked === "deleted") await receiveDeletion(client, docId);
  return {
    didConsolidate,
    shouldReplaceDoc:
      hasServerSnapshot ||
      (data.operations.length > 0 && localOperations.length > 0),
    pendingProviderOperations,
    ...(replacementDoc && { replacementDoc }),
    serverOperations: data.operations,
  };
}

/**
 * Finishes reconciliation synchronously so local edits cannot land between
 * rebuilding a replacement document and swapping it into the cache.
 *
 * `pendingMemoryOperations` is resolved by the caller rather than read from the
 * client here: exporting the undo history force-commits the live doc, which can
 * flush and delete the in-memory batch in the same synchronous turn.
 */
export function finalizeSyncReconciliation<
  D extends object,
  S extends object,
  O extends object,
>(
  client: DocSyncClient<D, S, O>,
  args: {
    docId: string;
    prepared: PreparedSyncReconciliation<D, O>;
    requestLocalVersion: number;
    pendingMemoryOperations: O[];
  },
): ReconcileSyncResult<D, O> {
  const { docId, prepared, requestLocalVersion, pendingMemoryOperations } =
    args;

  if (prepared.replacementDoc && prepared.shouldReplaceDoc) {
    const hasUnrebuildableLocalMemory =
      getLocalDocVersion(client, docId) > requestLocalVersion &&
      prepared.pendingProviderOperations.length === 0 &&
      pendingMemoryOperations.length === 0;

    if (hasUnrebuildableLocalMemory) {
      if (prepared.didConsolidate && prepared.serverOperations.length > 0) {
        return {
          type: "applyServerOperations",
          operations: prepared.serverOperations,
        };
      }
      return { type: "none" };
    }

    applyOperations(
      client,
      prepared.replacementDoc,
      prepared.pendingProviderOperations,
      { skipUndo: true },
    );
    applyOperations(client, prepared.replacementDoc, pendingMemoryOperations, {
      skipUndo: true,
    });
    return { type: "replaceDoc", doc: prepared.replacementDoc };
  }

  if (prepared.didConsolidate && prepared.serverOperations.length > 0) {
    return {
      type: "applyServerOperations",
      operations: prepared.serverOperations,
    };
  }

  return { type: "none" };
}
