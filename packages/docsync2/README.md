# @docukit/docsync2

## Example

```ts
import { ordered } from "@docukit/docnode";
import { DocSyncClient, indexedDBProvider } from "@docukit/docsync2/client";
import { DocNodeBinding, DocNodeValidators } from "@docukit/docsync2/docnode";
import { DocSyncServer } from "@docukit/docsync2/server";

const docSync = new DocSyncClient({
  docBinding: DocNodeBinding([
    { type: "note", mode: ordered(), extensions: [] },
  ]),
  server: { url: "ws://localhost:3000", auth: { getToken } },
  local: { provider: indexedDBProvider, getIdentity },
});

const query = docSync.queries.getDoc({
  type: "note",
  id: "note-1",
  createIfMissing: true,
});
const server = new DocSyncServer({
  validators: DocNodeValidators(),
  provider,
  authenticate,
});
```

## Differences From `@docukit/docsync`

- Uses TanStack Query for status, observers, and cache.
- The `QueryClient` is owned by DocSync and follows socket online state.
- Uses `docSync.queries.getDoc`.
- `getDoc({ createIfMissing: true })` creates the doc while seeding from the
  local provider if IndexedDB does not already have that doc.
- No React hooks, callback APIs, `QueryResult`, `FetchStatus`, or reducer state.
- Original DocSync squashes operations on the server.
- This rewrite aims to squash on the client, keeping the server CRDT-agnostic.
- The server validates and persists opaque serialized docs/operations.

## Why Presence Does Not Use TanStack Query

Presence is intentionally kept outside TanStack Query.

We evaluated modeling presence as its own query, but it did not provide enough
benefit for the complexity it added. Presence is short-lived, connection-scoped
state. It is only meaningful while a document is actively open, and it should not
behave like durable cached document data.

Using TanStack Query for presence removed some local state, but introduced a
similar amount of complexity elsewhere: custom query keys, exported validators,
cache writes for server-pushed patches, and extra public API surface for state
that should stay internal.

DocSync still uses TanStack Query for document data, fetch status, observers,
cache lifecycle, and mutations where those tools fit well. Presence stays on the
client because that model is simpler, closer to the original DocSync design, and
avoids treating ephemeral collaboration metadata as cached query data.

## Freshness Model

- IndexedDB stores DocSync domain data: serialized docs and queued operations.
- TanStack Query owns the in-memory reactive cache.
- `getDoc` owns the TanStack Query fetch lifecycle for remote freshness.
- Active docs invalidate `getDoc`; they do not run a separate sync mutation.
- IndexedDB seeds stale local data (`dataUpdatedAt: 0`), so remote sync can be
  `fetching` or `paused` while local data is visible.
- Sync can send a client snapshot; the server stores it only up to the request
  clock and keeps newer operations the client has not seen.

## `createIfMissing` Requires Observers

`createIfMissing` is handled by the active `getDoc` observer flow. It is intended
for React usage through `@docukit/docsync2-react`'s `useDoc`, or for code that
creates a real TanStack Query observer.

Calling `queryClient.fetchQuery(docSync.queries.getDoc({ createIfMissing: true,
... }))` directly is not the intended API. That call can run the query function
without the observer setup that seeds IndexedDB and the query cache.

## TODO

- Finish the delete-doc flow in both DocSync and DocSync2. The protocol exists,
  but the public client API and local/cache cleanup semantics still need to be
  completed. That comparison should also show whether TanStack Query simplifies
  delete handling in DocSync2.

Types: `D` is the live client doc, `S` is the serialized doc, and `O` is the
operation/update. `object` includes arrays, class instances, and `Uint8Array`.
