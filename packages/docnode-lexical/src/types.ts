import type { Klass, LexicalNode } from "lexical";

/**
 * Props of each node class that stay local (see
 * `syncLexicalWithDocPresenceOptions.excludedProperties`).
 */
export type ExcludedProperties = Map<Klass<LexicalNode>, Set<string>>;

/** Key mapping between Lexical keys and DocNode IDs */
export type KeyBinding = {
  lexicalKeyToDocNodeId: Map<string, string>;
  docNodeIdToLexicalKey: Map<string, string>;
};

/**
 * Selection data (DocNode IDs). Optional name/color when enriched for presence.
 * A point in a text also has the ids of the letters around it (`prev` before
 * it, `next` after it): a client puts the point after `prev` (else before
 * `next`), so that edits of other people before it do not shift it. Without
 * them (a point that is not in a text, or whose letters are gone or not
 * there yet) the point is its DocNode and offset.
 */
export type PresenceSelection = {
  anchor: { key: string; offset: number; prev?: string; next?: string };
  focus: { key: string; offset: number; prev?: string; next?: string };
  name?: string;
  color?: string;
};

/** User information attached to local presence. Missing fields use library defaults. */
export type PresenceUser = {
  name?: string | undefined;
  color?: string | undefined;
};

/**
 * Optional presence options for syncLexicalWithDoc.
 * Pass as third argument when you want to sync selection to presence and/or render remote cursors.
 */
export type syncLexicalWithDocPresenceOptions = {
  /** When provided, local selection is synced to presence and remote cursors can be rendered. */
  setPresence?:
    | ((selection: PresenceSelection | undefined) => void)
    | undefined;
  /** Outgoing presence user info. Missing name falls back to "Anonymous"; missing color uses the name or a random curated color. */
  user?: PresenceUser | undefined;
  /**
   * Props that each replica keeps for itself, by node class (the class
   * itself, not its subclasses) and by their name in the node's JSON, as
   * `@lexical/yjs` has them: they are not stored or sent, and a remote change
   * of the node keeps the local value. Every replica must pass the same.
   */
  excludedProperties?: ExcludedProperties | undefined;
};
