/** Key mapping between Lexical keys and DocNode IDs */
export type KeyBinding = {
  lexicalKeyToDocNodeId: Map<string, string>;
  docNodeIdToLexicalKey: Map<string, string>;
};

/**
 * Selection data (DocNode IDs). Optional name/color when enriched for presence.
 * The `key` of a point is the DocNode of its line, and its `offset` how many
 * letters of the line are before it (a line break or an image is one). It also
 * has the ids of the letters around it (`prev` before it, `next` after it): a
 * client puts the point after `prev` (else before `next`), so that edits of
 * other people before it do not shift it. A point between blocks is the
 * DocNode that they are in, and how many of them are before it.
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
};
