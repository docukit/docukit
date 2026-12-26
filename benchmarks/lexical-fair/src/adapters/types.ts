// What every subject provides, so that everything else is the same for both of them.
import type { LexicalEditor } from "lexical";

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
  kind: "docnode" | "yjs" | "yjs13";
  createReplica(paragraphs: string[]): Promise<Replica>;
  loadReplica(stored: Uint8Array): Promise<LoadedReplica>;
};

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
