import type { DocSyncClient } from "../index.js";

export function getOwnPresencePatch(
  client: DocSyncClient,
  docId: string,
): Record<string, unknown> {
  const state = client["_presenceDebounceState"].get(docId);
  if (state) return { [client["_clientId"]]: state.data };
  return {};
}
