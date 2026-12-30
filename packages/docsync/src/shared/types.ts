// TODO: review this line! Importing socket.io and socket.io-client
// as dynamic imports produces environment pollution errors.
import type { PresenceHandler } from "../server/handlers/presence.js";
import type { SyncHandler } from "../server/handlers/sync.js";
import type { UnsubscribeDocHandler } from "../server/handlers/unsubscribe.js";

/**
 * DocSync Type Definitions
 *
 * This file contains all type definitions for the DocSync library.
 */

// TO-DECIDE: should params in fn's be objects?
type DocBindingHistory<D extends object> =
  | {
      exportHistory(doc: D): unknown;
      importHistory(doc: D, history: unknown): void;
    }
  | { exportHistory?: never; importHistory?: never };

export type DocBinding<
  D extends object = object,
  S extends object = object,
  O extends object = object,
> = {
  // method syntax is required to avoid type errors
  create(type: string, id?: string): { doc: D; docId: string };
  /** Loads a stored document. `docId` is the id it is stored with. */
  deserialize(serializedDoc: S, docId: string): D;
  serialize(doc: D): S;
  onChange(
    doc: D,
    cb: (ev: { operations: O; flags?: TransactionFlags }) => void,
  ): void;
  applyOperations(doc: D, operations: O, flags?: TransactionFlags): void;
  dispose(doc: D): void;
} & DocBindingHistory<D>;

// Keep this local instead of importing from @docukit/docnode because DocNode is
// an optional peer dependency of @docukit/docsync.
export type TransactionFlags = { skipUndo?: boolean };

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

/**
 * Shared request payload for the sync event (client sends, server receives).
 *
 * The first sync of a document on a connection subscribes to it: it carries
 * the clock of the client's copy and gets back what the client lacks. From
 * then on the server pushes every batch other clients save, in the order it
 * saves them, over the same connection, so later syncs carry only operations.
 */
export type SyncRequest<S = unknown, O = unknown> =
  | {
      type: string;
      docId: string;
      operations: O[];
      serializedDoc: S | null;
      clock: number;
    }
  | {
      docId: string;
      operations: O[];
      type?: never;
      serializedDoc?: never;
      clock?: never;
    };

/** What a subscription gets back: everything the server has after its clock. */
export type LiveSyncData<S, O> = {
  docId: string;
  deleted?: never;
  operations: O[];
  serializedDoc: S | null;
  clock: number;
  /**
   * Nothing was saved: the client must subscribe again from its stored clock.
   * Either the server has no copy of a doc the client already synced, and needs
   * its `serializedDoc`, or the client lacks a batch that was never pushed to
   * it. A subscribed sync tells them apart by `clock`: it is 0 in the first.
   */
  needsSerializedDoc?: true;
};

export type DeletedSyncData = { docId: string; deleted: true };

/**
 * Shared response for the sync event (server sends, client receives). A
 * subscribed sync gets only the clock of its batch: everything before it was
 * already pushed. A deleted ID is a successful lookup: no edits were accepted.
 */
export type SyncResponse<S = unknown, O = unknown> = Result<
  LiveSyncData<S, O> | { clock: number; deleted?: never } | DeletedSyncData,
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

/** Shared request/response for the unsubscribe-doc event. */
export type UnsubscribeDocRequest = { docId: string };
export type UnsubscribeDocResponse = { success: boolean };

export type DocSyncEventName = "sync" | "presence" | "unsubscribe-doc";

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

export type SerializedDocPayload<S> = {
  serializedDoc: S;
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

export type ClientToServerEvents<S, O> = {
  sync: SyncHandler<S, O>;
  presence: PresenceHandler;
  "unsubscribe-doc": UnsubscribeDocHandler;
};

export type ServerToClientEvents<O> = {
  // Server sends the verified identity for local persistence.
  identity: (payload: IdentityPayload) => void;
  /**
   * A batch the server saved for a document this connection subscribed to,
   * pushed in the server's order and without its clock: it is the one after
   * the last batch this connection received or saved. Without `operations`,
   * the batch came from another tab of the same device, which already has
   * them in its shared storage.
   */
  operations: (docId: string, operations?: O[]) => void;
  // The document is permanently deleted.
  "doc-deleted": (payload: { docId: string }) => void;
  /**
   * The document has batches that were not pushed to this connection, such as
   * one saved while deleting another document. The client subscribes again.
   */
  dirty: (payload: { docId: string }) => void;
  // Server notifies clients whether another user is online in the same document
  collaboration: (payload: {
    docId: string;
    hasCollaborators: boolean;
  }) => void;
  // Server notifies clients about presence updates
  presence: (payload: { docId: string; presence: Presence }) => void;
};
