import type { JsonDoc, Operations } from "@docukit/docnode";
// TODO: review this line! Importing socket.io and socket.io-client
// as dynamic imports produces environment pollution errors.
import type { DeleteDocHandler } from "../server/handlers/deleteDoc.js";
import type { PresenceHandler } from "../server/handlers/presence.js";
import type { SyncHandler } from "../server/handlers/sync.js";
import type { UnsubscribeDocHandler } from "../server/handlers/unsubscribe.js";

/**
 * DocSync Type Definitions
 *
 * This file contains all type definitions for the DocSync library.
 */

// ============================================================================
// Utility Types
// ============================================================================

export type MaybePromise<T> = T | Promise<T>;

// ============================================================================
// Monads
// ============================================================================

export type Result<D, E = Error> =
  | { data: D; error?: never }
  | { data?: never; error: E };

// ============================================================================
// DocSync Events (Request/Response)
// ============================================================================

/** Shared request payload for the sync event (client sends, server receives). */
export type SyncRequest = {
  type: string;
  docId: string;
  operations: Operations[];
  serializedDoc: JsonDoc | null;
  clock: number;
};

/** Shared response for the sync event (server sends, client receives). */
export type SyncResponse = Result<
  {
    docId: string;
    operations: Operations[];
    serializedDoc: JsonDoc | null;
    clock: number;
    /**
     * The server has no copy of a doc the client already synced. Nothing was
     * saved: the client must repeat the request with its `serializedDoc`.
     */
    needsSerializedDoc?: true;
  },
  {
    type: "AuthorizationError" | "DatabaseError" | "ValidationError";
    message: string;
  }
>;

/** Shared request/response for the presence event. */
export type PresenceRequest = { docId: string; presence: unknown };
export type PresenceResponse = Result<
  void,
  { type: "AuthorizationError"; message: string }
>;

/** Shared request/response for the delete-doc event. */
export type DeleteDocRequest = { docId: string };
export type DeleteDocResponse = { success: boolean };

/** Shared request/response for the unsubscribe-doc event. */
export type UnsubscribeDocRequest = { docId: string };
export type UnsubscribeDocResponse = { success: boolean };

export type DocSyncEventName =
  | "sync"
  | "presence"
  | "delete-doc"
  | "unsubscribe-doc";

// ============================================================================
// Presence (shared)
// ============================================================================

/**
 * Presence is a record of user IDs to their presence data.
 * It is used to track the presence of users in a document.
 */
export type Presence<T = unknown> = Record<string, T>;

// ============================================================================
// Provider Types (shared payload only; Provider/Context are in client/types and server/types)
// ============================================================================

export type SerializedDocPayload = {
  serializedDoc: JsonDoc;
  docId: string;
  clock: number;
};

export type IdentityPayload = { userId: string };

// ============================================================================
// Socket.IO Types
// ============================================================================

/**
 * Socket.IO type definitions derived from DocSync events.
 */

export type ClientToServerEvents = {
  sync: SyncHandler;
  presence: PresenceHandler;
  "delete-doc": DeleteDocHandler;
  "unsubscribe-doc": UnsubscribeDocHandler;
};

export type ServerToClientEvents = {
  // Server sends the verified identity for local persistence.
  identity: (payload: IdentityPayload) => void;
  // Server notifies clients that a document has been modified
  dirty: (payload: { docId: string }) => void;
  // Server notifies clients whether another user is online in the same document
  collaboration: (payload: {
    docId: string;
    hasCollaborators: boolean;
  }) => void;
  // Server notifies clients about presence updates
  presence: (payload: { docId: string; presence: Presence }) => void;
};
