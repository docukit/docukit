import type { DocSyncClient } from "../index.js";

export function getLocalDocVersion(
  client: DocSyncClient,
  docId: string,
): number {
  return client["_docsCache"].get(docId)?.localVersion ?? 0;
}

export function markLocalDocChanged(
  client: DocSyncClient,
  docId: string,
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;
  cacheEntry.localVersion += 1;
}
