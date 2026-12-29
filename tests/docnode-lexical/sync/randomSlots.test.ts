import { LexicalDocNode } from "@docukit/docnode-lexical";
import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSlot,
  $getSlotHost,
  $getSlotNames,
  $isElementNode,
  $isParagraphNode,
  $isTextNode,
  $removeSlot,
  $setSelection,
  $setSlot,
  type LexicalNode,
} from "lexical";
import { expect, test } from "vitest";
import { randomBelow } from "../../utils/random.js";
import { seedCount, seedTimeout } from "../../utils/seeds.js";
import {
  $nodesUnder,
  CardNode,
  QuoteCardNode,
  SLOT_NODES,
  slotTreeOf,
} from "../slots.js";
import {
  afterEdit,
  createPeer,
  createPeers,
  serverOrder,
  syncAsOne,
  update,
  type Peer,
} from "../utils.js";

// Two people fill, move, swap, retype and empty the slots of the same
// document offline, at random, and then sync, for some rounds. A third one
// only looks, with the caret somewhere. All of them must always show what an
// editor that loads the document shows.

const SLOTS = ["title", "body", "footer"];

const $line = (text: string) =>
  $createParagraphNode().append(...(text ? [$createTextNode(text)] : []));

/** Whether `node` is `other`, or has it in it. */
const $has = (node: LexicalNode, other: LexicalNode) =>
  [node, ...$nodesUnder(node)].some((each) => each.is(other));

function edit(peer: Peer, random: (below: number) => number) {
  if (random(100) < 12) {
    peer.doc.undoManager.undo();
    peer.doc.forceCommit();
    return;
  }
  const pick = <T>(list: T[]) => list[random(list.length)];
  update(peer, () => {
    // Lexical wants no caret in what an app takes out of a slot.
    $setSelection(null);
    const nodes = $nodesUnder($getRoot());
    const isHost = (node: LexicalNode) =>
      node instanceof CardNode || node instanceof QuoteCardNode;
    const host = pick([$getRoot(), ...nodes.filter(isHost)])!;
    const name = pick(SLOTS)!;
    const inSlot = $getSlot(host, name);
    const block = pick(
      nodes.filter((node) => $isParagraphNode(node) || isHost(node)),
    );
    const text = pick(nodes.filter((node) => $isElementNode(node)));
    const kind = random(100);
    if (kind < 20) {
      $setSlot(host, name, $line(pick(["", "one", "two"])!));
    } else if (kind < 25) {
      const items = ["a", "b"].map((item) =>
        $createListItemNode().append($createTextNode(item)),
      );
      // Lexical does not take a list right in a slot.
      const list = $createListNode("bullet").append(...items);
      $setSlot(host, name, $create(QuoteCardNode).append(list));
    } else if (kind < 30) {
      const card = random(2) === 0 ? $create(CardNode) : $create(QuoteCardNode);
      $setSlot(host, name, card);
    } else if (kind < 38) {
      $removeSlot(host, name);
    } else if (kind < 55) {
      // A block goes to a slot, from another one or from the text.
      if (block && !$has(block, host)) $setSlot(host, name, block);
    } else if (kind < 62) {
      const other = pick(SLOTS)!;
      const otherNode = $getSlot(host, other);
      if (!inSlot || !otherNode || name === other) return;
      $setSlot(host, other, inSlot);
      $setSlot(host, name, otherNode);
    } else if (kind < 70) {
      // A block goes out of its slot, or to another place.
      if (!block) return;
      const slotHost = $getSlotHost(block);
      if (slotHost)
        for (const slot of $getSlotNames(slotHost))
          if ($getSlot(slotHost, slot)?.is(block)) $removeSlot(slotHost, slot);
      $getRoot().append(block);
    } else if (kind < 80) {
      if (!$isParagraphNode(inSlot)) return;
      const heading = $createHeadingNode("h1").append(...inSlot.getChildren());
      $setSlot(host, name, heading);
    } else if (kind < 93) {
      if (!$isParagraphNode(text)) return;
      text.selectEnd().insertText("xy");
      const last = text.getLastChild();
      if (random(2) > 0 || $getSlotHost(text) || !$isTextNode(last)) return;
      // Enter, with one letter after the caret.
      const caret = last.getTextContentSize() - 1;
      last.select(caret, caret).insertParagraph();
    } else if (block && !$getSlotHost(block)) block.remove();
  });
}

/** Once a person edits, what the slots hid is shown: no text is missing. */
async function expectNothingHidden(peer: Peer) {
  update(peer, () => void $getRoot().append($line("new")));
  await afterEdit();
  const stored: string[] = [];
  peer.doc.root.descendants().forEach((docNode) => {
    if (docNode.is(LexicalDocNode)) stored.push(docNode.state.t.get());
  });
  const shown = peer.editor
    .getEditorState()
    .read(() => $nodesUnder($getRoot()).filter($isTextNode))
    .map((node) => node.__text);
  expect(shown.join("")).toHaveLength(stored.join("").length);
}

/** Puts the caret at the end of a random line. */
const look = (peer: Peer, random: (below: number) => number) =>
  update(peer, () => {
    const lines = $nodesUnder($getRoot()).filter((node) =>
      $isElementNode(node),
    );
    lines[random(lines.length)]?.selectEnd();
  });

// A seed is one session of 3 rounds; CI runs seeds 1 to 100, `SEEDS=n`
// runs 1 to n (see `tests/utils/seeds.ts`).
test(
  "all the editors show the slots of the document they share",
  { timeout: seedTimeout(8000) },
  async () => {
    for (let seed = 1; seed <= seedCount(100); seed++) {
      // As in `randomEdits.test.ts`: it frees the documents of each seed.
      await new Promise((resolve) => setImmediate(resolve));
      const random = randomBelow(seed * 7919);
      const peers = createPeers(
        () => {
          const [card, quote] = [$create(CardNode), $create(QuoteCardNode)];
          $getRoot().append(card, quote.append($line("text")), $line("end"));
          $setSlot(card, "title", $line("Trip"));
          $setSlot(card, "body", $line("Pack"));
          $setSlot(quote, "title", $line("Will"));
        },
        3,
        SLOT_NODES,
        { undo: true },
      );
      let [first, second] = [peers[0]!, peers[1]!];
      const reader = peers[2]!;
      for (let round = 0; round < 3; round++) {
        for (const peer of [first, second]) {
          for (let i = 0; i < 3; i++) edit(peer, random);
          await expectNothingHidden(peer);
        }
        for (const peer of [first, reader]) look(peer, random);
        if (random(2) === 0) [first, second] = [second, first];
        // One that was away gets all that each one did in one message.
        const away = createPeer(first.start, SLOT_NODES);
        for (const peer of [first, second]) {
          const sent = [...peer.sent];
          syncAsOne(peer, away);
          peer.sent.push(...sent);
        }
        second = serverOrder(first, second, [reader]);
        const message = `seed ${seed}, round ${round}`;
        for (const peer of [away, first, second, reader]) {
          const loaded = createPeer(peer.doc.toJSON(), SLOT_NODES);
          expect(slotTreeOf(peer), message).toBe(slotTreeOf(loaded));
          if (peer === away) continue;
          expect(peer.doc.toJSON(), message).toStrictEqual(first.doc.toJSON());
          peer.start = peer.doc.toJSON();
        }
      }
    }
  },
);
