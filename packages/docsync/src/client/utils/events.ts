import type { Operations } from "@docukit/docnode";
import type { SyncRequest, SyncResponse } from "../../shared/types.js";

// ============================================================================
// Event payload types
// ============================================================================

export type DisconnectEvent = { reason: string };

export type ChangeEvent = {
  docId: string;
  origin: "local" | "network" | "local-broadcast";
  operation: Operations;
};

/** Emitted once after sync completes (success or error). */
export type SyncEvent = { req: SyncRequest } & (
  | SyncResponse
  | { error: { type: "NetworkError"; message: string }; data?: never }
);

export type DocLoadEvent = {
  docId: string;
  source: "cache" | "local" | "created";
  refCount: number;
};

export type DocUnloadEvent = { docId: string; refCount: number };

// ============================================================================
// Event map and emitter
// ============================================================================

export type ClientEventMap = {
  connect: undefined;
  disconnect: DisconnectEvent;
  change: ChangeEvent;
  sync: SyncEvent;
  docLoad: DocLoadEvent;
  docUnload: DocUnloadEvent;
  /**
   * The server runs another DocSync version and rejected this client. The
   * client stops trying to connect and keeps working offline. Ask the user
   * to reload the page to get the new version: a reload of its own would
   * loop until the new client is deployed.
   */
  versionMismatch: undefined;
};

export type ClientEventName = keyof ClientEventMap;

export type ClientEventEmitter = {
  listeners: {
    [K in ClientEventName]: Set<(payload: ClientEventMap[K]) => void>;
  };
  on<K extends ClientEventName>(
    event: K,
    cb: (payload: ClientEventMap[K]) => void,
  ): () => void;
  emit<K extends ClientEventName>(event: K, payload?: ClientEventMap[K]): void;
};

export function createClientEventEmitter(): ClientEventEmitter {
  const listeners: {
    [K in ClientEventName]: Set<(payload: ClientEventMap[K]) => void>;
  } = {
    connect: new Set(),
    disconnect: new Set(),
    change: new Set(),
    sync: new Set(),
    docLoad: new Set(),
    docUnload: new Set(),
    versionMismatch: new Set(),
  };

  function on<K extends ClientEventName>(
    event: K,
    cb: (payload: ClientEventMap[K]) => void,
  ): () => void {
    const set = listeners[event];
    set.add(cb as (p: ClientEventMap[ClientEventName]) => void);
    return () => {
      set.delete(cb as (p: ClientEventMap[ClientEventName]) => void);
    };
  }

  function emit<K extends ClientEventName>(
    event: K,
    payload?: ClientEventMap[K],
  ): void {
    const set = listeners[event];
    for (const fn of set) {
      (fn as (p: ClientEventMap[K] | undefined) => void)(payload);
    }
  }

  return { listeners, on, emit };
}
