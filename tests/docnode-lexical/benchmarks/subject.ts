import type { LexicalEditor } from "lexical";
import type { DocumentView, Edit, PeerName } from "./editing.js";

/** What every subject (DocNode, `@lexical/y`) provides, so that the rest is the same for both. */
export type Subject = {
  /** `init` runs on the first peer; the others start from what the server stored. */
  createSession(init: Edit, peers: PeerName[]): Promise<Session>;
  /** One replica bound to an editor, with these paragraphs, for the sizes. */
  createReplica(paragraphs: string[]): Replica;
};

export type PeerHandle = {
  /** Runs one edit in this peer's editor (a discrete update), as a user would. */
  edit(edit: Edit): void;
  undo(): void;
  redo(): void;
  /** The race page's notation. */
  describe(): string;
  view(): DocumentView;
};

export type Session = {
  peers: Partial<Record<PeerName, PeerHandle>>;
  /** After every step: online peers send what they made. */
  settle(): Promise<void>;
  offline(): void;
  /** Peers connect in this order: the first one's batches come first in the server order. */
  sync(order: PeerName[]): Promise<void>;
  errors(): string[];
  dispose(): void;
};

export type Replica = {
  editor: LexicalEditor;
  update(edit: Edit): void;
  /** The batches it made since the last call (one per transaction), as they go on the wire. */
  takeBatches(): Uint8Array[];
  /** The stored document, as a server stores it. */
  stored(): Uint8Array;
  dispose(): void;
};

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
