// What every subject provides, so that everything else is the same for all of them.
import type { LexicalEditor } from "lexical";

import type { DocumentView, Edit, PeerName } from "../cases/editing.ts";

export type PeerHandle = {
  /** Runs one edit in this peer's editor (a discrete update), as a user would. */
  edit(fn: Edit): void;
  undo(): void;
  redo(): void;
  /** Raw race notation (the published page's). */
  describe(): string;
  view(): DocumentView;
};

export type Session = {
  peers: Partial<Record<PeerName, PeerHandle>>;
  /** After every step: online peers send what they produced. */
  settle(): Promise<void>;
  offline(): void;
  /** Peers connect in this order: the first one's batches come first in the server order. */
  sync(order: PeerName[]): Promise<void>;
  errors(): string[];
  dispose(): void;
};

/** One replica bound to an editor, for the measurements. */
export type Replica = {
  editor: LexicalEditor;
  update(fn: () => void): void;
  /** What the replica produced since the last call (one record per transaction), not serialized yet. */
  takeRecords(): unknown[];
  /** The stored document, as a server would store it. */
  storedBytes(): Uint8Array;
  dispose(): void;
};

export type LoadedReplica = { editor: LexicalEditor; dispose(): void };

export type Subject = {
  kind: "docnode" | "yjs";
  /** `init` runs on the first peer; the others start from what the server stored. */
  createSession(init: Edit, peers: PeerName[]): Promise<Session>;
  createReplica(paragraphs: string[]): Promise<Replica>;
  loadReplica(stored: Uint8Array): Promise<LoadedReplica>;
  /** A record as it goes on the wire. */
  recordBytes(record: unknown): Uint8Array;
};

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
