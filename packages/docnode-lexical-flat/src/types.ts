/**
 * The selection of a user, as other people and the undo manager can find it
 * in their own editors. `key` is the line that a point is in (the id of the
 * letter that the document has where the line starts), or a table, a cell or
 * the root; `offset` is how many letters of the line are before it.
 *
 * A point in a line also has the ids of the letters around it (`prev` before
 * it, `next` after it): it goes after `prev`, or else before `next`, so the
 * edits of other people do not shift it. Without them it is its line and
 * offset.
 */
export type PresenceSelection = {
  anchor: { key: string; offset: number; prev?: string; next?: string };
  focus: { key: string; offset: number; prev?: string; next?: string };
  name?: string;
  color?: string;
};

/** Who the user is for the others. */
export type PresenceUser = {
  /** `"Anonymous"` without it. */
  name?: string | undefined;
  /** One that goes with the name, or any, without it. */
  color?: string | undefined;
};

/** The options of `syncLexicalWithDoc` to show the cursors of other people. */
export type syncLexicalWithDocPresenceOptions = {
  /**
   * Gets the selection of the user each time that it changes, to send it to
   * the others: `undefined` once the editor loses the focus.
   */
  setPresence?:
    | ((selection: PresenceSelection | undefined) => void)
    | undefined;
  user?: PresenceUser | undefined;
};
