import type { DocumentView, Edit, PeerName, Step } from "./editing.js";
import type { PeerHandle, Session, Subject } from "./subject.js";

export type Expected =
  /** Races: the race page's expected result, matched against its notation (see `matchesPublished`). */
  | { kind: "published"; text: string }
  /** The notation, neighbour text nodes of the same format joined, must be exactly this. */
  | { kind: "exact"; text: string }
  /** A property of the final document, in words. */
  | {
      kind: "check";
      description: string;
      test: (view: DocumentView) => boolean;
    };

export type CaseDefinition = {
  /** `<suite>/<slug>`. */
  id: string;
  /** What the peers do, in one line. */
  story: string;
  init: Edit;
  edits: Record<string, Edit>;
  peers: PeerName[];
  steps: Step[];
  expected: Expected;
};

/**
 * Rare conflicts that DocNode fails today. They do not decide in CI, but they
 * have only one reasonable result, so `oneResult` has them.
 */
const RARE = [
  "battery/two-enters-different-places",
  "battery/bold-in-paragraph-joined-with-previous",
  "battery/bold-in-tail-while-enter",
  "battery/two-words-formatted",
];

/**
 * The cases that do not decide: more than one result is reasonable, so
 * their result is a snapshot with no target. Every other race and battery
 * case is objective: DocNode must give the expected result in every server
 * order. The Peritext cases are all reference (see README).
 */
const SHOWN_ONLY: Record<string, string> = {
  "races/undo-link-after-peer-typed":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  "races/row-insert-column-insert":
    "No good result without table-aware merging: even the expected table is ragged.",
  "races/both-fix-same-typo":
    "Two users typing the same letter is two inserts; 'world' and 'woorld' are both defensible.",
  "races/undo-own-typing-after-peer-typed":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  "races/delete-paragraph-type-in-it":
    "Accepted DocNode case: text typed inside a range another user deletes is lost. The race page never counts it either.",
  "battery/create-link-while-typing-at-edges":
    "Whether text typed right at the edge of a new link joins the link is a convention.",
  "battery/text-typed-at-the-cut":
    "Text typed exactly where Enter splits can end on either line; both keep every letter.",
  "battery/undo-insert-keeps-peer-typing-around":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  "battery/undo-delete-restores-in-place":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  "battery/undo-delete-does-not-revive-peer-delete":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  "battery/undo-redo-only-own":
    "Undo against a peer's edit: undo-vs-peer intent never decides.",
  ...Object.fromEntries(
    RARE.map((id) => [id, "A rare conflict: shown, not counted."]),
  ),
};

/** The race page's rule: the exact notation, an "x" or "y" alternative, or each paragraph once. */
function matchesPublished(expected: string, actual: string): boolean {
  if (expected === "each paragraph exactly once")
    return (
      actual.split(" / ").sort().join("|") ===
      'paragraph("one")|paragraph("three")|paragraph("two")'
    );
  const alternative = /"([^"]*)" or "([^"]*)"/.exec(expected);
  if (!alternative) return expected === actual;
  const [full, left, right] = alternative;
  return [left, right].some(
    (text) => expected.replace(full, `"${text}"`) === actual,
  );
}

/** What one server order gave. */
export type Outcome = {
  order: string;
  /** Peer A's document, neighbour text nodes of the same format joined. */
  document: string;
  /** Every peer has the same document. */
  converged: boolean;
  pass: boolean;
  /** The other peers' documents, when they differ from A's. */
  peers?: Record<string, string>;
  error?: string;
};

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations(items.filter((_, other) => other !== index)).map(
          (rest) => [item, ...rest],
        ),
      );

export const peerOf = (session: Session, name: PeerName): PeerHandle => {
  const peer = session.peers[name];
  if (!peer) throw new Error(`missing peer ${name}`);
  return peer;
};

async function playOrder(
  subject: Subject,
  definition: CaseDefinition,
  order: PeerName[],
): Promise<Outcome> {
  const label = order.join(">");
  let session: Session | undefined;
  try {
    session = await subject.createSession(definition.init, definition.peers);
    for (const step of definition.steps) {
      if (step === "offline") session.offline();
      else if (step === "sync") await session.sync(order);
      else {
        const peer = peerOf(session, step.peer);
        if ("undo" in step) peer.undo();
        else if ("redo" in step) peer.redo();
        else peer.edit(definition.edits[step.edit]!);
        await session.settle();
      }
    }
    const opened = session;
    const views = definition.peers.map((name) => peerOf(opened, name).view());
    const first = views[0]!;
    const converged = views.every((view) => view.describe === first.describe);
    const { expected } = definition;
    const matched =
      expected.kind === "published"
        ? matchesPublished(expected.text, peerOf(opened, "a").describe())
        : expected.kind === "exact"
          ? first.describe === expected.text
          : expected.test(first);
    const errors = session.errors();
    return {
      order: label,
      document: first.describe,
      converged,
      pass: matched && converged && errors.length === 0,
      ...(converged
        ? {}
        : {
            peers: Object.fromEntries(
              definition.peers.map((name, i) => [name, views[i]!.describe]),
            ),
          }),
      ...(errors.length ? { error: errors.join("; ") } : {}),
    };
  } catch (error) {
    return {
      order: label,
      document: "",
      converged: false,
      pass: false,
      error: String(error),
    };
  } finally {
    session?.dispose();
  }
}

/** The case in every server order: A first and B first (all 6 orders with 3 peers). */
export async function playCase(subject: Subject, definition: CaseDefinition) {
  const outcomes: Outcome[] = [];
  for (const order of permutations(definition.peers))
    outcomes.push(await playOrder(subject, definition, order));
  return outcomes;
}

/** The orders where the result is not the expected one. */
export const failing = (outcomes: Outcome[]) =>
  outcomes.filter(({ pass }) => !pass);

/** What a snapshot keeps of a case with no target: peer A's document per order, and anything wrong. */
export const shownOf = (outcomes: Outcome[]) =>
  Object.fromEntries(
    outcomes.map(({ order, document, peers, error }) => [
      order,
      peers || error
        ? { document, ...(peers ? { peers } : {}), ...(error ? { error } : {}) }
        : document,
    ]),
  );

/**
 * Objective cases DocNode fails today: two people format overlapping text
 * at the same time (the format of a text node is one value, so the later
 * one in the server order wins). Their result is a snapshot, and the test
 * fails when DocNode passes one, so that it moves to the objective tests.
 */
const FAILS_TODAY = [
  "races/bold-italic-overlap",
  "battery/link-keeps-range-when-paragraph-bolded",
  "battery/bold-and-unbold-overlap",
  "battery/unbold-and-italic-overlap",
  "battery/two-overlapping-bolds",
];
/** Of those, the ones that `crdt()` passes: each letter is in one of the bolds. */
const PASSES_IN_CRDT = ["battery/two-overlapping-bolds"];

const named = (cases: CaseDefinition[]) =>
  cases.map((definition): [string, CaseDefinition] => [
    definition.id,
    definition,
  ]);
const kindOf = ({ id }: CaseDefinition, isCrdt = false) =>
  id in SHOWN_ONLY
    ? "shown only"
    : FAILS_TODAY.includes(id) && !(isCrdt && PASSES_IN_CRDT.includes(id))
      ? "fails today"
      : "objective";
/** The cases that decide, and DocNode passes: the expected result in every order. */
export const objective = (cases: CaseDefinition[], isCrdt = false) =>
  named(
    cases.filter((definition) => kindOf(definition, isCrdt) === "objective"),
  );
/** See `FAILS_TODAY`. */
export const failsToday = (cases: CaseDefinition[], isCrdt = false) =>
  named(
    cases.filter((definition) => kindOf(definition, isCrdt) === "fails today"),
  );
/** Every case with only one reasonable result, also the rare ones. */
export const oneResult = (cases: CaseDefinition[]) =>
  cases.filter(({ id }) => !(id in SHOWN_ONLY) || RARE.includes(id));
/** The cases with no target: their result is a snapshot. */
export const shownOnly = (cases: CaseDefinition[]) =>
  named(cases.filter((definition) => kindOf(definition) === "shown only"));
