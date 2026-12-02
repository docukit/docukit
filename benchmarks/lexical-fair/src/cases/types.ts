import type { DocumentView, Edit, PeerName, Step } from "./editing.ts";

export type Expected =
  /** Races: the published `exp` string, matched against the raw notation with the page's rule (score.ts). */
  | { kind: "published"; text: string }
  /** Battery: the normalized notation must be exactly this. */
  | { kind: "exact"; text: string }
  /** Battery: a property of the final document, described in words. */
  | {
      kind: "check";
      description: string;
      test: (view: DocumentView) => boolean;
    };

export type Suite = "races" | "battery" | "peritext";

export type CaseDefinition = {
  /** Stable id: `<suite>/<slug>`. The classification file keys on it. */
  id: string;
  suite: Suite;
  /** The case's own title (the race page's id for the races). */
  title: string;
  /** Where the case came from (race page group, or the research suites it merged). */
  source: string;
  /** One line: what the peers do, from the case's own steps. */
  story: string;
  init: Edit;
  edits: Record<string, Edit>;
  peers: PeerName[];
  steps: Step[];
  expected: Expected;
};

export const expectedText = (expected: Expected): string =>
  expected.kind === "check" ? expected.description : expected.text;
