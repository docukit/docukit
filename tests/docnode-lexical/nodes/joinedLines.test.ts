import { type DocNode } from "@docukit/docnode";
import { LexicalDocNode } from "@docukit/docnode-lexical";
import {
  $createListItemNode,
  $createListNode,
  $insertList,
  $isListItemNode,
  $removeList,
} from "@lexical/list";
import { $createQuoteNode } from "@lexical/rich-text";
import {
  $createParagraphNode,
  $createTextNode,
  $create,
  $getRoot,
  $isElementNode,
  $isTextNode,
  DecoratorNode,
  type Klass,
  type LexicalNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  createParagraphPeers,
  createPeers,
  editorJsonOf,
  type Peer,
  serverOrder,
  sync,
  update,
} from "../utils.js";
import { byMode } from "../../utils/mode.js";

/** A block without text, as a horizontal rule. */
class RuleNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("rule", { extends: DecoratorNode });
  }
  override isInline() {
    return false;
  }
}

/** The line that starts with `text`, or the one at an index. */
const $line = (line: string | number) => {
  const found =
    typeof line === "number"
      ? $getRoot().getChildAtIndex(line)
      : $getRoot()
          .getAllTextNodes()
          .find((node) => node.getTextContent().startsWith(line))
          ?.getParent();
  if (!$isElementNode(found)) throw new Error(`No line ${line}`);
  return found;
};

/** Presses Backspace at the start of a line. */
const backspace = (peer: Peer, line: string | number) =>
  update(peer, () => $line(line).selectStart().deleteCharacter(true));

const $at = (line: string, offset: number) => {
  const text = $line(line).getFirstChild();
  if (!$isTextNode(text)) throw new Error(`No text in ${line}`);
  return text.select(offset, offset);
};

const enter = (peer: Peer, line: string, offset: number) =>
  update(peer, () => void $at(line, offset).insertParagraph());

const type = (peer: Peer, line: string | number, text: string) =>
  update(peer, () => $line(line).selectEnd().insertText(text));

/** The blocks with text of the editor: an item of a list after a `- `. */
function linesOf(peer: Peer) {
  const lines = (node: LexicalNode): string[] => {
    if (!$isElementNode(node)) return [node.getType()];
    const children = node.getChildren();
    if (children.some($isElementNode)) return children.flatMap(lines);
    const type = $isListItemNode(node) ? "- " : "";
    return [type + node.getTextContent()];
  };
  return peer.editor.getEditorState().read(() => lines($getRoot()));
}

/**
 * Two people edit replicas of the editor `$build` makes at once, and the
 * server gives their batches in each order. Both editors, and a new one that
 * opens the document, must show the same: returns its lines for each order.
 */
function linesInBothOrders(
  peersOf: () => Peer[],
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
  nodes: Klass<LexicalNode>[] = [],
) {
  return [false, true].map((isReversed) => {
    const [peerA, peerB] = peersOf();
    a(peerA!);
    b(peerB!);
    const [first, second] = isReversed ? [peerB!, peerA!] : [peerA!, peerB!];
    const rebased = serverOrder(first, second, [], nodes);
    expect(editorJsonOf(first, nodes)).toStrictEqual(
      editorJsonOf(rebased, nodes),
    );
    return linesOf(first);
  });
}

/** How many nodes with children there are in `docNode`. */
function blocksIn(docNode: DocNode): number {
  let count = 1;
  docNode.children().forEach((child) => {
    if (child.is(LexicalDocNode) && child.state.k.get() !== "text")
      count += blocksIn(child);
  });
  return count;
}

const $list = () => {
  const items = ["one", "two", "three"].map((text) =>
    $createListItemNode().append($createTextNode(text)),
  );
  $getRoot().append($createListNode("bullet").append(...items));
};

describe("someone joins a line to the one before it, and at the same time someone else", () => {
  const orders = (other: (peer: Peer) => void) =>
    linesInBothOrders(
      () => createParagraphPeers(["Hello ", "world", "end"]),
      (peer) => backspace(peer, "world"),
      other,
    );
  const both = (...lines: string[]) => [lines, lines];

  test("presses Enter in it, and types in the new line", () => {
    expect(
      orders((peer) => {
        enter(peer, "world", 3);
        type(peer, "ld", "!");
      }),
    ).toStrictEqual(both("Hello wor", "ld!", "end"));
  });

  test("makes part of it bold", () => {
    expect(
      orders((peer) =>
        update(peer, () => {
          const selection = $at("world", 1);
          selection.focus.offset = 3;
          selection.formatText("bold");
        }),
      ),
    ).toStrictEqual(both("Hello world", "end"));
  });

  test("makes it an item of a list", () => {
    const item = ["Hello ", "- world", "end"];
    expect(
      orders((peer) =>
        update(peer, () => {
          $at("world", 0);
          $insertList("bullet");
        }),
      ),
    ).toStrictEqual([
      item,
      byMode({ ordered: ["Hello world", "end"], crdt: item }),
    ]);
  });

  test("joins it too", () => {
    expect(orders((peer) => backspace(peer, "world"))).toStrictEqual(
      both("Hello world", "end"),
    );
  });

  test("joins the next one to it", () => {
    expect(orders((peer) => backspace(peer, "end"))).toStrictEqual(
      both("Hello worldend"),
    );
  });
});

test("what someone types in an empty line that someone else deletes stays", () => {
  expect(
    linesInBothOrders(
      () => createParagraphPeers(["one", "", "two"]),
      (peer) => backspace(peer, 1),
      (peer) => type(peer, 1, " and more"),
    ),
  ).toStrictEqual([
    ["one and more", "two"],
    ["one and more", "two"],
  ]);
});

test.each([
  ["in an item", 1, ["one", "t", "wo", "three"]],
  ["at the end of an item", 3, ["one", "two", "", "three"]],
])(
  "Enter %s of a list that someone else turns into paragraphs makes one",
  (_name, offset, lines) => {
    expect(
      linesInBothOrders(
        () => createPeers($list),
        (peer) =>
          update(peer, () => {
            $at("two", 0);
            $removeList();
          }),
        (peer) => enter(peer, "two", offset),
      ),
    ).toStrictEqual([lines, lines]);
  },
);

test("undo of a join gives the line back, with what others typed in it", () => {
  const [a, b] = createParagraphPeers(["Hello ", "world", "end"], 2, {
    undo: true,
  });
  backspace(a!, "world");
  type(b!, "world", "!");
  sync([a!, b!]);
  expect(linesOf(a!)).toStrictEqual(["Hello world!", "end"]);
  a!.doc.undoManager.undo();
  sync([a!, b!]);
  for (const peer of [a!, b!]) {
    editorJsonOf(peer);
    expect(linesOf(peer)).toStrictEqual(["Hello ", "world!", "end"]);
  }
});

test("lines joined before go with the one that someone else moves", () => {
  const apart = ["A", "D", "E", "BC"];
  expect(
    linesInBothOrders(
      () => {
        const peers = createParagraphPeers(["A", "B", "C", "D", "E"]);
        backspace(peers[0]!, "C");
        sync(peers);
        return peers;
      },
      (peer) => backspace(peer, "BC"),
      (peer) => update(peer, () => void $getRoot().append($line("BC"))),
    ),
  ).toStrictEqual([apart, byMode({ ordered: ["ABC", "D", "E"], crdt: apart })]);
});

// Each line is in the one before it: as deep as there are lines.
test(
  "joining many lines from the last one up is not slow",
  { timeout: 5000 },
  () => {
    const lines = Array.from({ length: 250 }, (_, i) => `${i} `);
    const [a, b] = createParagraphPeers(lines);
    for (let i = lines.length - 1; i > 0; i--) backspace(a!, i);
    type(a!, 0, "end");
    sync([a!, b!]);
    expect(linesOf(b!)).toStrictEqual([lines.join("") + "end"]);
  },
);

test("a line that gets others again and again does not grow without end", () => {
  const [a, b] = createParagraphPeers(["one", "two"]);
  for (let i = 0; i < 100; i++) {
    enter(a!, "one", 3);
    backspace(a!, 1);
  }
  sync([a!, b!]);
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  expect(linesOf(b!)).toStrictEqual(["one", "two"]);
  expect(blocksIn(b!.doc.root)).toBeLessThan(30);
});

test("a rule that someone adds in a line that is joined shows after it", () => {
  const orders = linesInBothOrders(
    () => createParagraphPeers(["Hello ", "world"], 2, {}, [RuleNode]),
    (peer) => backspace(peer, "world"),
    (peer) =>
      update(peer, () => {
        $at("world", 3).insertNodes([$create(RuleNode)]);
      }),
    [RuleNode],
  );
  const split = ["Hello wor", "rule", "ld"];
  expect(orders).toStrictEqual([split, split]);
});

test("the paragraphs of a quote that holds blocks stay in it", () => {
  const [a, b] = createPeers(() => undefined);
  update(a!, () => {
    const lines = ["one", "two"].map((text) =>
      $createParagraphNode().append($createTextNode(text)),
    );
    $getRoot().append($createQuoteNode({ shadowRoot: true }).append(...lines));
  });
  sync([a!, b!]);
  expect(editorJsonOf(b!)).toStrictEqual(editorJsonOf(a!));
  expect(linesOf(b!)).toStrictEqual(["one", "two"]);
});
