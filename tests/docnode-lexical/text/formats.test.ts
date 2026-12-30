import { LexicalDocNode } from "@docukit/docnode-lexical";
import { $createLinkNode, $isLinkNode, $toggleLink } from "@lexical/link";
import {
  $createMarkNode,
  $isMarkNode,
  $wrapSelectionInMarkNode,
} from "@lexical/mark";
import { $patchStyleText } from "@lexical/selection";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getState,
  $isElementNode,
  $isLineBreakNode,
  $isTextNode,
  $setState,
  createState,
  type LexicalNode,
  type RangeSelection,
  type TextFormatType,
} from "lexical";
import { describe, expect, test } from "vitest";

import {
  $paragraphAt,
  $textAt,
  createParagraphPeers,
  createPeers,
  createTextPeers,
  docTextsOf,
  editAt,
  editorJsonOf,
  letterOperationsSent,
  looksStored,
  nodeOperationsSent,
  runsOf,
  type Peer,
  serverOrder,
  stateKeysSent,
  storedAt,
  sync,
  update,
} from "../utils.js";

/** The comments on a text, kept in a NodeState: a sorted list of ids. */
const comments = createState("comments", {
  parse: (value): string[] =>
    Array.isArray(value)
      ? value.filter((id) => typeof id === "string").sort()
      : [],
  isEqual: (a, b) => a.join() === b.join(),
});

/** Selects from `[` to `]` in the texts of the paragraphs and edits there. */
type Edit = (marked: string) => (peer: Peer) => void;

const edit =
  (run: (selection: RangeSelection) => void): Edit =>
  (marked) =>
  (peer) =>
    editAt(peer, marked, run);

/** The format that a selection has when a person makes it. */
const $withFormat = (selection: RangeSelection) => {
  const node = selection.anchor.getNode();
  if ($isTextNode(node)) selection.format = node.getFormat();
  return selection;
};

const format = (type: TextFormatType) =>
  edit((selection) => $withFormat(selection).formatText(type));
const bold = format("bold");
const unbold = edit((selection) => {
  selection.toggleFormat("bold");
  selection.formatText("bold");
});
const italic = format("italic");
const style = (styles: Record<string, string | null>) =>
  edit((selection) => $patchStyleText(selection, styles));
const link = (url: string | null) =>
  edit((selection) => {
    // `$toggleLink` reads the selection of the editor, which is this one.
    void selection;
    $toggleLink(url);
  });
/** Comments with a `MarkNode`, as Lexical's playground. */
const mark = (id: string) =>
  edit((selection) => $wrapSelectionInMarkNode(selection, false, id));
/** Comments with a NodeState of each text. */
const comment = (id: string) =>
  edit((selection) => {
    for (const node of selection.extract())
      if ($isTextNode(node))
        $setState(node, comments, [...$getState(node, comments), id].sort());
  });
const type = (text: string) =>
  edit((selection) => $withFormat(selection).insertText(text));
const enter = edit((selection) => void selection.insertParagraph());
const backspace = edit((selection) => selection.deleteCharacter(true));

/**
 * What a person sees, a string for each paragraph: each run of letters with
 * the same look is in braces after it: `Hi {b}`, or in brackets if it is in a
 * link or a comment: `[Hi](url)`.
 */
function seenBy(peer: Peer) {
  editorJsonOf(peer);
  const $see = (node: LexicalNode): string => {
    if ($isLineBreakNode(node)) return "/";
    if ($isElementNode(node)) {
      const inside = node.getChildren().map($see).join("");
      if ($isLinkNode(node)) return `[${inside}](${node.getURL()})`;
      if ($isMarkNode(node)) return `[${inside}](${node.getIDs().join()})`;
      return inside;
    }
    if (!$isTextNode(node)) return `<${node.getType()}>`;
    const looks = [
      ...(["bold", "italic"] as const).filter((each) => node.hasFormat(each)),
      node.getStyle().replace(/;$/, ""),
      ...$getState(node, comments),
    ].filter(Boolean);
    const text = node.getTextContent();
    return looks.length ? `${text}{${looks.join(", ")}}` : text;
  };
  return peer.editor
    .getEditorState()
    .read(() => $getRoot().getChildren().map($see), { editor: peer.editor });
}

/**
 * Two people edit `lines` at the same time. What each of them sees at the
 * end, which must be the same, and the same in both orders of the server.
 */
function bothSee(
  lines: string[],
  a: (peer: Peer) => void,
  b: (peer: Peer) => void,
) {
  const seen = [false, true].map((bFirst) => {
    const [peerA, peerB] = createParagraphPeers(lines);
    a(peerA!);
    b(peerB!);
    const first = bFirst ? peerB! : peerA!;
    const rebased = serverOrder(first, bFirst ? peerA! : peerB!);
    expect(seenBy(first)).toStrictEqual(seenBy(rebased));
    return seenBy(rebased);
  });
  expect(seen[1]).toStrictEqual(seen[0]);
  return seen[0]!;
}

describe("two people give a look to letters at the same time", () => {
  const line = "Pack the red tent";

  test.for<[string, (peer: Peer) => void, (peer: Peer) => void, string]>([
    [
      "two formats that overlap",
      bold("Pack [the red] tent"),
      italic("Pack the [red tent]"),
      "Pack the {bold}red{bold, italic} tent{italic}",
    ],
    [
      "a color and a size of the same letters",
      style({ color: "red" })("Pack the [red] tent"),
      style({ "font-size": "20px" })("Pack the [red] tent"),
      "Pack the red{color: red;font-size: 20px} tent",
    ],
    [
      "a link and a format of part of it",
      link("https://a.example")("Pack [the red tent]"),
      bold("Pack the [red] tent"),
      "Pack [the red{bold} tent](https://a.example)",
    ],
    [
      "two comments that overlap",
      mark("ana")("Pack [the red] tent"),
      mark("bob")("Pack the [red tent]"),
      "Pack [the ](ana)[red](ana,bob)[ tent](bob)",
    ],
    [
      "two comments that overlap, in a NodeState",
      comment("ana")("Pack [the red] tent"),
      comment("bob")("Pack the [red tent]"),
      "Pack the {ana}red{ana, bob} tent{bob}",
    ],
    [
      "a comment and words that another person types in it",
      mark("ana")("Pack [the red tent]"),
      type("big ")("Pack the |red tent"),
      "Pack [the big red tent](ana)",
    ],
  ])("%s", ([, a, b, seen]) => {
    expect(bothSee([line], a, b)).toStrictEqual([seen]);
  });

  test("the last one wins if they give the same one two values", () => {
    const [a, b] = createTextPeers("tent");
    style({ color: "red" })("[tent]")(a!);
    style({ color: "blue" })("[tent]")(b!);
    const rebased = serverOrder(a!, b!);
    expect(seenBy(rebased)).toStrictEqual(seenBy(a!));
    expect(["tent{color: red}", "tent{color: blue}"]).toContain(seenBy(a!)[0]);
  });

  test("one that takes the format away wins over nothing else", () => {
    const [a, b] = createTextPeers("red tent");
    bold("[red tent]")(a!);
    sync([a!, b!]);
    bold("[red] tent")(a!);
    italic("[red tent]")(b!);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(seenBy(peer)).toStrictEqual(["red{italic} tent{bold, italic}"]);
  });
});

describe("typing in bold, once another person has it", () => {
  /** Types `abc` in bold after `Hi`, a letter at a time. */
  function typedInBold() {
    const [a, b] = createTextPeers("Hi", 2);
    update(a!, () => {
      const selection = $textAt(0).select(2, 2);
      selection.toggleFormat("bold");
      selection.insertText("a");
    });
    type("b")("Hia|")(a!);
    type("c")("Hiab|")(a!);
    sync([a!, b!]);
    return [a!, b!] as const;
  }

  // The range of the format starts at the first letter that was typed.
  test.for([
    ["first", "Hi[a]bc", "Hi[bc]", "Hibc"],
    ["middle", "Hia[b]c", "Hi[ac]", "Hiac"],
  ] as const)(
    "loses the format for everyone after its %s letter is deleted",
    ([, letter, rest, line]) => {
      const [a, b] = typedInBold();
      type("")(letter)(a);
      sync([a, b]);
      unbold(rest)(a);
      sync([a, b]);
      expect(seenBy(b)).toStrictEqual([line]);
      // An edit of the other person does not bring it back.
      type("Z")("|" + line)(b);
      sync([a, b]);
      for (const peer of [a, b])
        expect(seenBy(peer)).toStrictEqual(["Z" + line]);
    },
  );
});

test("a style keeps the quotes and the semicolons of its values", () => {
  const styles = {
    "font-family": `"O'Reilly; (Sans", 'say \\'hi\\';'`,
    "background-image": `url(data:image/png;base64,AA) , url("a;)b")`,
    color: "red",
  };
  const [a, b] = createTextPeers("tent");
  style(styles)("[tent]")(a!);
  sync([a!, b!]);
  expect(looksStored(b!)).toStrictEqual([
    Object.fromEntries(
      Object.entries(styles).map(([name, value]) => [":" + name, value]),
    ),
  ]);
});

describe("the look of letters that go to another line", () => {
  test.for<[string, string[], (p: Peer) => void, (p: Peer) => void, string[]]>([
    [
      "someone joins the line",
      ["Food:", "red apples"],
      backspace("Food:\n|red apples"),
      bold("Food:\n[red] apples"),
      ["Food:red{bold} apples"],
    ],
    [
      "someone presses Enter in it",
      ["Pack the red tent"],
      enter("Pack the |red tent"),
      bold("Pack [the red] tent"),
      ["Pack the {bold}", "red{bold} tent"],
    ],
    [
      "someone presses Enter in a comment",
      ["Pack the red tent"],
      enter("Pack the |red tent"),
      mark("ana")("Pack [the red] tent"),
      ["Pack [the ](ana)", "[red](ana) tent"],
    ],
  ])("%s", ([, lines, a, b, seen]) => {
    expect(bothSee(lines, a, b)).toStrictEqual(seen);
  });

  test("a comment on several lines is on each one, for everyone", () => {
    const peers = createParagraphPeers(["Pack the tent", "and the food"]);
    comment("ana")("Pack [the tent\nand] the food")(peers[0]!);
    sync(peers);
    for (const peer of peers)
      expect(seenBy(peer)).toStrictEqual([
        "Pack the tent{ana}",
        "and{ana} the food",
      ]);
  });
});

describe("what is stored of the look of letters", () => {
  test("typing in bold writes one key at its start, and again at its end", () => {
    const [a, b] = createTextPeers("Hi");
    update(a!, () => {
      const selection = $textAt(0).select(2, 2);
      selection.toggleFormat("bold");
      selection.insertText("a");
    });
    type("b")("Hia|")(a!);
    type("c")("Hiab|")(a!);
    update(a!, () => {
      const selection = $textAt(0, 1).select(3, 3);
      selection.toggleFormat("bold");
      selection.insertText("d");
    });
    type("e")("Hiabcd|")(a!);
    // The same key: that its author types in bold, and up to where.
    const [key] = Object.keys(storedAt(a!));
    expect(stateKeysSent(a!).flat()).toStrictEqual([key, key]);
    expect(looksStored(a!)).toStrictEqual([{ "+1": 1 }]);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(seenBy(peer)).toStrictEqual(["Hiabc{bold}de"]);
  });

  test("letters that are not in the document take no time, and a broken key does nothing", () => {
    const [a] = createTextPeers("red tent", 1);
    const { doc } = a!;
    const text = doc.root.first;
    if (!text?.is(LexicalDocNode)) throw new Error("No line");
    const id = text.state.t.idAt(0);
    const root: LexicalDocNode["additionalState"] = doc.root.additionalState;
    root.set("~a.0", [1, { "+1": 1 }, 0, id, 1e12]);
    root.set("~a.1", [2, { "+2": 1 }, 0, id, "many"]);
    root.set("~a.2", [3, { "+2": 1 }, 0, id, 1, -1e9, 1]);
    doc.forceCommit();
    expect(seenBy(a!)).toStrictEqual(["red tent{bold}"]);
    unbold("[red tent]")(a!);
    expect(seenBy(a!)).toStrictEqual(["red tent"]);
    expect(Object.keys(storedAt(a!))).toStrictEqual(["~a.1", "~a.2"]);
  });

  test("two equal texts that Lexical does not join stay two", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append(
        $createParagraphNode().append(
          ...["Hi ", "you"].map((text) =>
            $createTextNode(text).toggleUnmergeable(),
          ),
        ),
      ),
    );
    update(b!, () => $textAt(0, 1).spliceText(1, 0, "X"));
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(runsOf(peer)).toStrictEqual(["Hi ", "yXou"]);
  });

  test("a line break in a link is in the link for everyone", () => {
    const [a, b] = createPeers(() => {
      const node = $createLinkNode("https://a.example");
      node.append(
        $createTextNode("Tent"),
        $createLineBreakNode(),
        $createTextNode("and food"),
      );
      $getRoot().append($createParagraphNode().append(node));
    });
    // The letters of a line break are not in the places that `edit` counts.
    bold("Tent[and] food")(b!);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(seenBy(peer)).toStrictEqual([
        "[Tent/and{bold} food](https://a.example)",
      ]);
  });

  test("a comment on a comment that is deleted leaves the other one", () => {
    const [a, b] = createPeers(() =>
      $getRoot().append(
        $createParagraphNode().append(
          $createMarkNode(["ana", "bob"]).append($createTextNode("tent")),
        ),
      ),
    );
    update(a!, () => {
      const node = $paragraphAt(0).getFirstChild();
      if ($isMarkNode(node)) node.deleteID("ana");
    });
    type("X")("te|nt")(b!);
    sync([a!, b!]);
    for (const peer of [a!, b!])
      expect(seenBy(peer)).toStrictEqual(["[teXnt](bob)"]);
  });
});

describe("one change of a line deletes only what it takes away", () => {
  test("the `**` of a word typed in Markdown", () => {
    // As the shortcut of `@lexical/markdown`: both `**`, and the format.
    const shortcut = (peer: Peer) =>
      update(peer, () => {
        const [before, word, after] = $textAt(0).splitText(5, 13);
        before?.setTextContent("Pack ");
        word?.setTextContent("warm");
        word?.toggleFormat("bold");
        after?.setTextContent(" hats");
      });
    expect(
      bothSee(
        ["Pack **warm** hats"],
        shortcut,
        type("X")("Pack **wa|rm** hats"),
      ),
    ).toStrictEqual(["Pack waXrm{bold} hats"]);
  });

  test("a paragraph that an agent writes again", () => {
    const rewrite = (peer: Peer) =>
      update(peer, () =>
        $paragraphAt(0).replace(
          $createParagraphNode().append(
            $createTextNode("Sales grew by 5 percent in the last quarter."),
          ),
        ),
      );
    expect(
      bothSee(
        ["Revenue grew by 4 percent in the quarter."],
        rewrite,
        type(" (net)")("Revenue grew by 4 percent| in the quarter."),
      ),
    ).toStrictEqual(["Sales grew by 5 percent (net) in the last quarter."]);
  });
});

test("a format writes no letter and no node", () => {
  const [a] = createTextPeers("Pack the red tent", 1);
  bold("Pack [the red] tent")(a!);
  link("https://a.example")("Pack the [red tent]")(a!);
  expect(letterOperationsSent(a!)).toStrictEqual([]);
  expect(nodeOperationsSent(a!)).toStrictEqual([]);
  expect(docTextsOf(a!)).toStrictEqual([["Pack the red tent"]]);
});
