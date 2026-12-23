import type { Doc, Operations } from "@docukit/docnode";
import type { SyncResponse } from "../../../../shared/types.js";
import type { DocSyncClient } from "../../../index.js";
import type { ClientProvider, OperationsBatch } from "../../../types.js";
import { getLocalDocVersion } from "../../../utils/localDocVersion.js";

export type ReconcileSyncResult =
  | { type: "none" }
  | { type: "replaceDoc"; doc: Doc }
  | { type: "applyServerOperations"; operations: Operations[] };

type PreparedSyncReconciliation = {
  didConsolidate: boolean;
  shouldReplaceDoc: boolean;
  pendingProviderOperations: Operations[];
  replacementDoc?: Doc;
  serverOperations: Operations[];
};

/** Applies operations that the undo history does not record. */
function applyOperations(doc: Doc, operations: Operations[]): void {
  for (const op of operations) doc.applyOperations(op, { skipUndo: true });
}

/**
 * Performs the asynchronous provider transaction and prepares a possible
 * replacement. The live in-memory document is intentionally left untouched.
 */
export async function prepareSyncReconciliation(
  client: DocSyncClient,
  args: {
    provider: ClientProvider;
    docId: string;
    operationsBatches: OperationsBatch[];
    localOperations: Operations[];
    data: Extract<SyncResponse, { data: unknown }>["data"];
    isCurrent: () => boolean;
  },
): Promise<PreparedSyncReconciliation> {
  const {
    provider,
    docId,
    operationsBatches,
    localOperations,
    data,
    isCurrent,
  } = args;
  const hasServerSnapshot = data.serializedDoc !== null;
  let didConsolidate = false;
  let pendingProviderOperations: Operations[] = [];
  let replacementDoc: Doc | undefined;

  const acknowledgedIds = new Set(operationsBatches.map((batch) => batch.id));

  await provider.transaction("readwrite", async (ctx) => {
    if (!isCurrent()) return;
    const stored = await ctx.getSerializedDoc({ docId });
    if (!isCurrent()) return;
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

    const baseSerializedDoc = data.serializedDoc ?? stored?.serializedDoc;
    if (baseSerializedDoc === undefined) return;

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

    const doc = client["_docTypes"].load(baseSerializedDoc, docId);
    applyOperations(doc, data.operations);
    applyOperations(doc, localOperations);
    const serializedDoc = doc.toJSON({ unsafe: true });

    const recheckStored = await ctx.getSerializedDoc({ docId });
    if (!isCurrent()) return;
    if (stored !== undefined && recheckStored?.clock !== stored.clock) return;
    if (stored === undefined && recheckStored !== undefined) return;

    // Once the snapshot write starts, finish the matching operation cleanup in
    // this transaction even if the connection changes. Returning between the
    // two writes could commit a snapshot that already contains the operations
    // while leaving those same operations queued to be applied a second time.
    await ctx.saveSerializedDoc({ serializedDoc, docId, clock: data.clock });
    if (acknowledgedIds.size > 0) {
      await ctx.deleteOperations({ docId, ids: [...acknowledgedIds] });
    }
    replacementDoc = doc;
    didConsolidate = true;
  });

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
export function finalizeSyncReconciliation(
  client: DocSyncClient,
  args: {
    docId: string;
    prepared: PreparedSyncReconciliation;
    requestLocalVersion: number;
    pendingMemoryOperations: Operations[];
  },
): ReconcileSyncResult {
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
      prepared.replacementDoc,
      prepared.pendingProviderOperations,
    );
    applyOperations(prepared.replacementDoc, pendingMemoryOperations);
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
