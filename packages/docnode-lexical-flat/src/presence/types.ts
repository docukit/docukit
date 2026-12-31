import type { LexicalEditor, NodeKey } from "lexical";
import type { PresenceSelection } from "../types.js";

/** The selection of another person, with who they are. */
export type LexicalPresence = PresenceSelection & {
  name: string;
  color: string;
};

/** The selections of the other people, by any id of each one. */
export type Presence = Record<string, LexicalPresence>;

export type CursorSelection = {
  anchor: { key: NodeKey; offset: number };
  focus: { key: NodeKey; offset: number };
  caret: HTMLElement;
  color: string;
  name: HTMLSpanElement;
  /** What is drawn over each line of it. */
  selections: { box: HTMLElement; background: HTMLElement }[];
};

export type Cursor = {
  color: string;
  name: string;
  selection: CursorSelection | undefined;
};

/** The cursors that an editor shows. */
export type PresenceBinding = {
  editor: LexicalEditor;
  cursorsContainer: HTMLElement | undefined;
  cursors: Map<string, Cursor>;
};
