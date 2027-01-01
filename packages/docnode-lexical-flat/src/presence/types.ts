import type { PresenceSelection } from "../types.js";

/** The selection of another person, with who they are. */
export type LexicalPresence = PresenceSelection & {
  name: string;
  color: string;
};

/** The selections of the other people, by any id of each one. */
export type Presence = Record<string, LexicalPresence>;
