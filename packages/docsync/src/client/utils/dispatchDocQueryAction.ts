import type { DocSyncClient } from "../index.js";
import type { DocData } from "../types.js";
import { createQueryResultReducer } from "./queryResultReducer.js";

export function dispatchLocalDocFound(
  client: DocSyncClient,
  docId: string,
  data: DocData,
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;

  const reducer = createQueryResultReducer({
    initialState: cacheEntry.queryResult,
  });
  const next = reducer.action.localDocFound({ data });
  if (next !== cacheEntry.queryResult) client["_emitQueryResult"](docId, next);
}

export function dispatchLocalQueryError(
  client: DocSyncClient,
  docId: string,
  error: Error,
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;

  const reducer = createQueryResultReducer({
    initialState: cacheEntry.queryResult,
  });
  const next = reducer.action.localQueryError({ error });
  if (next !== cacheEntry.queryResult) client["_emitQueryResult"](docId, next);
}

export function dispatchAllDocQueriesConnected(client: DocSyncClient): void {
  const updates = [...client["_docsCache"]].map(([docId, cacheEntry]) => ({
    docId,
    result: createQueryResultReducer({
      initialState: cacheEntry.queryResult,
    }).action.connected(undefined),
  }));
  client["_emitQueryResults"](updates);
}

export function dispatchAllDocQueriesConnectionError(
  client: DocSyncClient,
  error: Error,
): void {
  const updates = [...client["_docsCache"]].map(([docId, cacheEntry]) => ({
    docId,
    result: createQueryResultReducer({
      initialState: cacheEntry.queryResult,
    }).action.connectionError({ error }),
  }));
  client["_emitQueryResults"](updates);
}

export function dispatchAllDocQueriesDisconnected(client: DocSyncClient): void {
  const updates = [...client["_docsCache"]].map(([docId, cacheEntry]) => ({
    docId,
    result: createQueryResultReducer({
      initialState: cacheEntry.queryResult,
    }).action.disconnected(undefined),
  }));
  client["_emitQueryResults"](updates);
}

export function dispatchNetworkDocFound(
  client: DocSyncClient,
  docId: string,
  data: DocData,
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;

  const reducer = createQueryResultReducer({
    initialState: cacheEntry.queryResult,
  });
  const next = reducer.action.networkDocFound({ data });
  if (next !== cacheEntry.queryResult) client["_emitQueryResult"](docId, next);
}

export function dispatchNetworkDocNotFound(
  client: DocSyncClient,
  docId: string,
  payload: { createIfMissing: boolean },
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;

  const reducer = createQueryResultReducer({
    initialState: cacheEntry.queryResult,
  });
  const next = reducer.action.networkDocNotFound(payload);
  if (next !== cacheEntry.queryResult) client["_emitQueryResult"](docId, next);
}

export function dispatchNetworkQueryError(
  client: DocSyncClient,
  docId: string,
  error: Error,
): void {
  const cacheEntry = client["_docsCache"].get(docId);
  if (!cacheEntry) return;

  const reducer = createQueryResultReducer({
    initialState: cacheEntry.queryResult,
  });
  const next = reducer.action.networkQueryError({ error });
  if (next !== cacheEntry.queryResult) client["_emitQueryResult"](docId, next);
}
