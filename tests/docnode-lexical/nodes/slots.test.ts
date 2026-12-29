import { syncLexicalWithDoc } from "@docukit/docnode-lexical";
import {
  $createListItemNode,
  $createListNode,
  $isListItemNode,
} from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $getSlot,
  $getSlotHost,
  $getSlotNameWithinHost,
  $isDecoratorNode,
  $isElementNode,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $removeSlot,
  $setSlot,
  createEditor,
  type LexicalNode,
  type ParagraphNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $nodesUnder,
  CardNode,
  QuoteCardNode,
  SLOT_NODES,
  slotTreeOf,
} from "../slots.js";
import {
  afterEdit,
  createLexicalDoc,
  createPeer,
  createPeers,
  nodeOperationsSent,
  serverOrder,
  sync,
  syncAsOne,
  syncTo,
  update,
  type Peer,
} from "../utils.js";

const $line = (text: string) =>
  $createParagraphNode().append($createTextNode(text));

/** The host of the document, its first node. */
function $host() {
  const host = $getRoot().getFirstChild();
  if (!$isElementNode(host) && !$isDecoratorNode(host))
    throw new Error("No host");
  return host;
}

function $inSlot(name: string) {
  const node = $getSlot($host(), name);
  if (!$isElementNode(node)) throw new Error(`Nothing in ${name}`);
  return node;
}

/** What the editor shows: one that loads the document must show the same. */
function shownIn(peer: Peer) {
  const shown = slotTreeOf(peer);
  expect(slotTreeOf(createPeer(peer.doc.toJSON(), SLOT_NODES))).toBe(shown);
  return shown;
}

const $card = () => {
  const card = $create(CardNode);
  $getRoot().append(card);
  $setSlot(card, "title", $line("Trip"));
};

const type = (name: string, at: number, text: string) => (peer: Peer) =>
  update(peer, () => {
    const node = $inSlot(name).getFirstChild();
    if (!$isTextNode(node)) throw new Error("No text");
    node.spliceText(at, 0, text);
  });

const fill = (name: string, text: string) => (peer: Peer) =>
  update(peer, () => void $setSlot($host(), name, $line(text)));

const $fullCard = () => {
  $card();
  $setSlot($host(), "body", $line("Pack"));
};

const typeAtCaret = (peer: Peer, text: string) =>
  update(peer, () => {
    const selection = $getSelection();
    if ($isRangeSelection(selection)) selection.insertText(text);
  });

/** Makes the node of the title a heading, with what is in it. */
const retitle = (peer: Peer) =>
  update(peer, () => {
    const heading = $createHeadingNode("h1");
    $setSlot(
      $host(),
      "title",
      heading.append(...$inSlot("title").getChildren()),
    );
  });

/** Both peers show the same after `edits`, one at a time. */
function after($build: () => void, ...edits: ((peer: Peer) => void)[]) {
  const [a, b] = createPeers($build, 2, SLOT_NODES);
  for (const edit of edits) {
    edit(a!);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe(shownIn(a!));
  }
  return shownIn(b!);
}

describe("named slots", () => {
  test("are in the document, with children or without", () => {
    expect(after($card)).toBe("card[title: paragraph(Trip)]");
    expect(
      after(() => {
        const quote = $create(QuoteCardNode).append($line("To be"));
        $getRoot().append(quote);
        $setSlot(quote, "author", $line("Will"));
      }),
    ).toBe("quote-card[author: paragraph(Will)](paragraph(To be))");
  });

  test("sync what is typed in them, filled, replaced and removed", () => {
    expect(after($card, type("title", 4, "s"))).toBe(
      "card[title: paragraph(Trips)]",
    );
    expect(after($card, fill("body", "Pack"), fill("title", "Walk"))).toBe(
      "card[body: paragraph(Pack), title: paragraph(Walk)]",
    );
    const remove = (peer: Peer) =>
      update(peer, () => void $removeSlot($host(), "title"));
    expect(after($card, remove)).toBe("card");
    // Lexical takes any name.
    expect(after($card, remove, fill("", "Walk"))).toBe(
      "card[: paragraph(Walk)]",
    );
  });

  test("keep their node when it goes to another slot, or out of it", () => {
    const [a, b] = createPeers($card, 2, SLOT_NODES);
    update(a!, () => void $setSlot($host(), "body", $inSlot("title")));
    // The new slot, and the node that goes to it.
    expect(nodeOperationsSent(a!)).toStrictEqual(["insert", "move"]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card[body: paragraph(Trip)]");
    update(a!, () => {
      const line = $inSlot("body");
      $removeSlot($host(), "body");
      $getRoot().append(line);
    });
    expect(nodeOperationsSent(a!)).toStrictEqual(["move"]);
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card paragraph(Trip)");
    update(a!, () => {
      const line = $getRoot().getLastChild();
      if ($isElementNode(line)) $setSlot($host(), "title", line);
    });
    sync([a!, b!]);
    expect(shownIn(b!)).toBe("card[title: paragraph(Trip)]");
  });

  test("several go out of them in one update", () => {
    const $build = () => {
      $getRoot().append($line("end"));
      for (const name of ["a", "b", "c"])
        $setSlot($getRoot(), name, $line(name));
    };
    const takeOut = (peer: Peer) =>
      update(peer, () => {
        const lines = ["a", "c"].flatMap((name) => {
          const line = $getSlot($getRoot(), name);
          $removeSlot($getRoot(), name);
          return line ?? [];
        });
        $getRoot().append(...lines, $line("d"));
      });
    expect(after($build, takeOut)).toBe(
      "root[b: paragraph(b)](paragraph(end) paragraph(a) paragraph(c) paragraph(d))",
    );
  });

  test("two nodes change slots with each other", () => {
    const swap = (peer: Peer) =>
      update(peer, () => {
        const [title, body] = [$inSlot("title"), $inSlot("body")];
        $setSlot($host(), "title", body);
        $setSlot($host(), "body", title);
      });
    expect(after($fullCard, swap, type("title", 4, "s"))).toBe(
      "card[body: paragraph(Trip), title: paragraph(Packs)]",
    );
  });

  test("the caret of another person in a node that leaves its slot", () => {
    for (const edit of [
      fill("title", "Walk"),
      (peer: Peer) => update(peer, () => void $removeSlot($host(), "title")),
    ]) {
      const [a, b] = createPeers($card, 2, SLOT_NODES);
      update(b!, () => void $inSlot("title").selectEnd());
      edit(a!);
      sync([a!, b!]);
      const shown = shownIn(a!);
      typeAtCaret(b!, "typed");
      sync([a!, b!]);
      expect(shownIn(a!)).toBe(shown);
      expect(shownIn(b!)).toBe(shown);
    }
  });

  test("the ones of the root do not go to the next document of the editor", () => {
    const [a] = createPeers(
      () => {
        $getRoot().append($line("text"));
        $setSlot($getRoot(), "title", $line("Trip"));
      },
      1,
      SLOT_NODES,
    );
    const editor = createEditor({ nodes: SLOT_NODES });
    const unbind = syncLexicalWithDoc(editor, a!.doc);
    editor.update(
      () => {
        const title = $getSlot($getRoot(), "title");
        if ($isElementNode(title)) title.selectEnd();
      },
      { discrete: true },
    );
    unbind();
    const next = createLexicalDoc();
    syncLexicalWithDoc(editor, next);
    editor.update(() => void $getRoot().append($line("new")), {
      discrete: true,
    });
    expect(JSON.stringify(next.toJSON())).not.toContain("Trip");
  });

  test("a node in one can change its type", () => {
    const [a, b] = createPeers($card, 2, SLOT_NODES);
    retitle(a!);
    type("title", 4, "s")(b!);
    sync([a!, b!]);
    expect(shownIn(a!)).toBe("card[title: heading(Trips)]");
    expect(shownIn(b!)).toBe("card[title: heading(Trips)]");
  });
});

test("a new line and a new slot of the root in one message", () => {
  const [a, b] = createPeers(
    () => void $getRoot().append($line("end")),
    2,
    SLOT_NODES,
  );
  update(a!, () => $getRoot().getFirstChild()?.insertBefore($line("start")));
  update(a!, () => void $setSlot($getRoot(), "aside", $line("side")));
  syncAsOne(a!, b!);
  expect(shownIn(b!)).toBe(shownIn(a!));
  expect(shownIn(b!)).toContain("paragraph(start)");
});

describe("two people at once", () => {
  /** What all see in the end, for each order of the server. */
  const together = (
    a: (peer: Peer) => void,
    b: (peer: Peer) => void,
    $build = $card,
  ) =>
    [false, true].map((isReversed) => {
      const [peerA, peerB] = createPeers($build, 2, SLOT_NODES);
      a(peerA!);
      b(peerB!);
      const [first, second] = isReversed ? [peerB!, peerA!] : [peerA!, peerB!];
      const rebased = serverOrder(first, second);
      expect(shownIn(first)).toBe(shownIn(rebased));
      return shownIn(rebased);
    });

  test("type in the same slot: both texts stay", () => {
    const shown = "card[title: paragraph(A Trips)]";
    expect(
      together(type("title", 0, "A "), type("title", 4, "s")),
    ).toStrictEqual([shown, shown]);
  });

  // The place of a node and its slot are one thing: the text is always shown.
  test("move the same node into a slot, out of it, or to another place", () => {
    const $build = () => {
      $fullCard();
      const quote = $create(QuoteCardNode).append($line("To be"));
      $getRoot().append(quote, $line("end"));
      $setSlot($getRoot(), "aside", $line("side"));
    };
    const $lineOf = (text: string) => {
      const node = $nodesUnder($getRoot()).find(
        (each) => $isParagraphNode(each) && each.getTextContent() === text,
      );
      if (!$isParagraphNode(node)) throw new Error(`No ${text}`);
      return node;
    };
    const $out = (node: LexicalNode) => {
      const host = $getSlotHost(node);
      const name = $getSlotNameWithinHost(node);
      if (host && name !== null) $removeSlot(host, name);
      return node;
    };
    const $quote = () => {
      const quote = $getRoot().getChildAtIndex(1);
      if (!(quote instanceof QuoteCardNode)) throw new Error("No quote");
      return quote;
    };
    const moves: ((node: ParagraphNode) => void)[] = [
      (node) => void $setSlot($host(), "footer", node),
      (node) => void $setSlot($quote(), "author", node),
      (node) => void $quote().append($out(node)),
      (node) => void $getRoot().append($out(node)),
    ];
    const move =
      (text: string, to: (node: ParagraphNode) => void) => (peer: Peer) =>
        update(peer, () => to($lineOf(text)));
    for (const text of ["Trip", "side", "end"])
      for (const [i, one] of moves.entries())
        for (const other of moves.slice(i + 1))
          for (const shown of together(
            move(text, one),
            move(text, other),
            $build,
          ))
            expect(shown.split(`paragraph(${text})`)).toHaveLength(2);
  });

  test("fill the same slot: one of the two is shown", () => {
    for (const shown of together(fill("body", "one"), fill("body", "two")))
      expect(shown).toMatch(
        /^card\[body: paragraph\((one|two)\), title: paragraph\(Trip\)\]$/,
      );
  });

  test("fill the same slot: the next edit shows the other one after the block", async () => {
    for (const isReversed of [false, true]) {
      const [a, b] = createPeers($card, 2, SLOT_NODES);
      fill("body", "one")(a!);
      fill("body", "two")(b!);
      const [first, second] = isReversed ? [b!, a!] : [a!, b!];
      const rebased = serverOrder(first, second);
      fill("footer", "new")(first);
      await afterEdit();
      syncTo(first, rebased);
      const shown = shownIn(first);
      expect(shownIn(rebased)).toBe(shown);
      expect([
        "card[body: paragraph(one), footer: paragraph(new), title: paragraph(Trip)] paragraph(two)",
        "card[body: paragraph(two), footer: paragraph(new), title: paragraph(Trip)] paragraph(one)",
      ]).toContain(shown);
    }
  });

  test("fill the same slot with a node that has its own: it goes out whole", async () => {
    const fillQuote = (text: string) => (peer: Peer) =>
      update(peer, () => {
        const quote = $create(QuoteCardNode).append($line(text));
        $setSlot(quote, "title", $line(`Title ${text}`));
        $setSlot($host(), "body", quote);
      });
    const [a, b] = createPeers($card, 2, SLOT_NODES);
    fillQuote("one")(a!);
    fillQuote("two")(b!);
    const rebased = serverOrder(a!, b!);
    fill("footer", "new")(a!);
    await afterEdit();
    syncTo(a!, rebased);
    const shown = shownIn(a!);
    expect(shownIn(rebased)).toBe(shown);
    for (const text of ["one", "two"])
      expect(shown).toContain(
        `quote-card[title: paragraph(Title ${text})](paragraph(${text}))`,
      );
  });

  // Only some nodes are right in a list or a table.
  test("fill the same slot of a list item: the other one goes after the list", async () => {
    const $list = () => {
      const item = $createListItemNode().append($createTextNode("Milk"));
      $getRoot().append($createListNode("bullet").append(item));
    };
    const fillItem = (text: string) => (peer: Peer) =>
      update(peer, () => {
        const item = $nodesUnder($getRoot()).find($isListItemNode);
        if (item) $setSlot(item, "note", $line(text));
      });
    const [a, b] = createPeers($list, 2, SLOT_NODES);
    fillItem("one")(a!);
    fillItem("two")(b!);
    const rebased = serverOrder(a!, b!);
    update(a!, () => void $getRoot().append($line("new")));
    await afterEdit();
    syncTo(a!, rebased);
    const shown = shownIn(a!);
    expect(shownIn(rebased)).toBe(shown);
    expect(shown).toMatch(
      /^list\(listitem\[note: paragraph\((one|two)\)\]\(Milk\)\) paragraph\((one|two)\) paragraph\(new\)$/,
    );
  });

  // One that only moves the caret is not an edit, but others wait for it.
  test.each([
    ["edits", () => void $getRoot().append($line("from the app"))],
    ["moves the caret", () => void $getRoot().selectEnd()],
  ])(
    "fill the same slot, and an app %s in its listener: both are there",
    async (name, $inListener) => {
      const [a, b] = createPeers($card, 2, SLOT_NODES);
      fill("body", "one")(a!);
      fill("body", "two")(b!);
      serverOrder(a!, b!);
      a!.editor.registerUpdateListener(({ dirtyElements, tags }) => {
        if (dirtyElements.has("root") && !tags.has("from the app"))
          a!.editor.update($inListener, { tag: "from the app" });
      });
      fill("footer", "new")(a!);
      await new Promise((resolve) => setImmediate(resolve));
      const shown = shownIn(a!);
      for (const text of ["one", "two", "new"])
        expect(shown).toContain(`paragraph(${text})`);
      expect(shown.includes("from the app")).toBe(name === "edits");
    },
  );

  test("make the same node a heading: there is one", () => {
    const shown = "card[body: paragraph(Pack), title: heading(Trip)]";
    expect(together(retitle, retitle, $fullCard)).toStrictEqual([shown, shown]);
  });

  test("one makes an empty node a heading, and the other types in it", () => {
    const $emptyCard = () => {
      $card();
      $setSlot($host(), "title", $createParagraphNode());
    };
    const typeTitle = (peer: Peer) =>
      update(peer, () => void $inSlot("title").select().insertText("Trip"));
    const shown = "card[title: heading(Trip)]";
    expect(together(retitle, typeTitle, $emptyCard)).toStrictEqual([
      shown,
      shown,
    ]);
  });

  test("move two nodes to the same slot: one of the two is shown", () => {
    const toFooter = (name: string) => (peer: Peer) =>
      update(peer, () => void $setSlot($host(), "footer", $inSlot(name)));
    for (const shown of together(
      toFooter("title"),
      toFooter("body"),
      $fullCard,
    ))
      expect(shown).toMatch(/^card\[footer: paragraph\((Trip|Pack)\)\]$/);
  });

  test("the one that hides another goes to another slot: both are shown", () => {
    const [a, b, reader] = createPeers($card, 3, SLOT_NODES);
    fill("body", "one")(a!);
    fill("body", "two")(b!);
    syncTo(a!, reader!);
    syncTo(b!, reader!);
    const [mover, moved, left] = shownIn(reader!).includes("one")
      ? [a!, "one", "two"]
      : [b!, "two", "one"];
    update(mover, () => void $setSlot($host(), "footer", $inSlot("body")));
    syncTo(mover, reader!);
    expect(shownIn(reader!)).toBe(
      `card[body: paragraph(${left}), footer: paragraph(${moved}), title: paragraph(Trip)]`,
    );
  });

  test("one fills a slot, the other fills it again, and the first is undone", () => {
    const [a, b] = createPeers($card, 2, SLOT_NODES, { undo: true });
    for (const [peer, text] of [
      [a!, "one"],
      [b!, "two"],
    ] as const) {
      fill("body", text)(peer);
      sync([a!, b!]);
    }
    a!.doc.undoManager.undo();
    a!.doc.forceCommit();
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(shownIn(peer)).toBe(
        "card[body: paragraph(two), title: paragraph(Trip)]",
      );
  });

  test("fill the same slot, and the one that is shown is undone", () => {
    const [a, b] = createPeers($card, 2, SLOT_NODES, { undo: true });
    fill("body", "one")(a!);
    fill("body", "two")(b!);
    sync([a!, b!]);
    const shown = shownIn(a!);
    const [undone, left] = shown.includes("one") ? [a!, "two"] : [b!, "one"];
    undone.doc.undoManager.undo();
    undone.doc.forceCommit();
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(shownIn(peer)).toBe(
        `card[body: paragraph(${left}), title: paragraph(Trip)]`,
      );
  });

  describe("one moves a line to a slot", () => {
    const $build = () => {
      $getRoot().append($create(CardNode), $line("Trip to Rome"));
    };
    const $moved = () => {
      const node = $getRoot().getChildAtIndex(1);
      if (!$isParagraphNode(node)) throw new Error("No line");
      return node;
    };
    const $text = () => {
      const text = $moved().getFirstChild();
      if (!$isTextNode(text)) throw new Error("No text");
      return text;
    };
    const toTitle = (peer: Peer) =>
      update(peer, () => void $setSlot($host(), "title", $moved()));

    // The new line, with the text after the caret, goes to the slot with the
    // one before it, and a slot shows one.
    test("the other presses Enter in it: the next edit shows the new line", async () => {
      const enter = (peer: Peer) =>
        update(peer, () => void $text().select(4, 4).insertParagraph());
      for (const isReversed of [false, true])
        for (const [name, title] of [
          ["title", "New"],
          ["footer", "Trip"],
        ] as const) {
          const [a, b] = createPeers($build, 2, SLOT_NODES);
          toTitle(a!);
          enter(b!);
          const [first, second] = isReversed ? [b!, a!] : [a!, b!];
          const rebased = serverOrder(first, second);
          fill(name, "New")(rebased);
          await afterEdit();
          syncTo(rebased, first);
          for (const peer of [first, rebased]) {
            expect(shownIn(peer)).toContain(`title: paragraph(${title})`);
            expect(shownIn(peer)).toMatch(/\] paragraph\( to Rome\)$/);
          }
        }
    });

    test("the other also does: it is there", () => {
      const shown = "card[title: paragraph(Trip to Rome)]";
      expect(together(toTitle, toTitle, $build)).toStrictEqual([shown, shown]);
    });

    test("the other changes its format, or its own slot: it goes with it", () => {
      const bold = (peer: Peer) =>
        update(peer, () => void $text().select(0, 4).formatText("bold"));
      const fillMoved = (peer: Peer) =>
        update(peer, () => void $setSlot($moved(), "note", $line("New")));
      for (const shown of together(toTitle, bold, $build)) {
        expect(shown).toContain("Trip");
        expect(shown).toContain(" to Rome");
      }
      for (const shown of together(toTitle, fillMoved, $build))
        expect(shown).toBe(
          "card[title: paragraph[note: paragraph(New)](Trip to Rome)]",
        );
    });
  });

  test("a new heading gets a slot, the other fills it, and the first is undone", () => {
    const [a, b] = createPeers(
      () => void $getRoot().append($line("one"), $line("two")),
      2,
      SLOT_NODES,
      { undo: true },
    );
    update(a!, () => {
      const heading = $createHeadingNode("h1");
      $getRoot().getFirstChild()?.replace(heading, true);
      $setSlot(heading, "title", $line("name"));
    });
    sync([a!, b!]);
    update(b!, () => {
      const line = $getRoot().getLastChild();
      if ($isParagraphNode(line)) $setSlot($host(), "title", line);
    });
    sync([a!, b!]);
    a!.doc.undoManager.undo();
    a!.doc.forceCommit();
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(shownIn(peer)).toBe("paragraph[title: paragraph(two)](one)");
  });
});
