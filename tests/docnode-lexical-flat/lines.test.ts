import { $createHeadingNode } from "@lexical/rich-text";
import { $createTextNode, $getRoot, $isElementNode } from "lexical";
import { describe, expect, test } from "vitest";
import { isCrdt, only } from "../utils/mode.js";
import {
  $line,
  $paragraph,
  $paragraphs,
  createPeers,
  editAt,
  redo,
  shown,
  shownByAll,
  syncAll,
  typeAt,
  typeKeys,
  undo,
  update,
  type Peer,
} from "./utils.js";

test("an empty document has nothing, and gets lines", () => {
  const peers = createPeers(() => undefined);
  expect(shownByAll(peers)).toBe("");
  update(peers[0]!, () => $paragraphs("one", "", "two"));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: one\np:\np: two");
});

test("two people type in the same line", () => {
  const peers = createPeers(() => $paragraphs("hello world"));
  const [ana, bob] = peers;
  typeAt(ana!, "|hello world", "oh ");
  typeAt(bob!, "hello world|", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: oh hello world!");
});

test("who types letter by letter keeps their word together", () => {
  const peers = createPeers(() => $paragraphs("ab"));
  const [ana, bob] = peers;
  editAt(ana!, "a|b", () => undefined);
  editAt(bob!, "a|b", () => undefined);
  typeKeys(ana!, "xyz");
  typeKeys(bob!, "123");
  syncAll(peers);
  expect(["p: axyz123b", "p: a123xyzb"]).toContain(shownByAll(peers));
});

test("a letter that repeats the one next to it goes where the caret is", () => {
  const peers = createPeers(() => $paragraphs("aaa"));
  const [ana, bob] = peers;
  // Between the first two letters, which the other one deletes.
  editAt(ana!, "a|aa", (selection) => selection.insertText("a"));
  editAt(bob!, "a[aa]", (selection) => selection.removeText());
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: aa");
});

test("a word that changes keeps what somebody else types in it, not the next one", () => {
  const peers = createPeers(() => $paragraphs("a quick brown fox jumps over"));
  const [ana, bob] = peers;
  update(ana!, () =>
    $getRoot()
      .getAllTextNodes()[0]
      ?.setTextContent("a quick red fox leaps over"),
  );
  typeAt(bob!, "a quick br|own fox jumps over", "XX");
  syncAll(peers);
  // In `ordered()` what is typed inside a deleted text goes with it.
  expect(shownByAll(peers)).toMatch(
    isCrdt()
      ? /^p: a quick (XXred|redXX) fox leaps over$/
      : /^p: a quick red fox leaps over$/,
  );
});

// In `ordered()` the END of a line that somebody joins is hidden, not deleted.
describe("the ENDs that are hidden do not pile up", () => {
  const LIMIT = 50;
  const hiddenIn = ({ doc }: Peer) =>
    JSON.stringify(doc.toJSON()).split('"x":true').length - 1;

  test("after many joins, and each one is undone", () => {
    const [ana] = createPeers(() => $paragraphs("one two", "end"));
    editAt(ana!, "one| two\nend", () => undefined);
    for (let i = 0; i < 60; i++) {
      editAt(ana!, "one| two\nend", (x) => x.insertParagraph());
      editAt(ana!, "one\n| two\nend", (x) => x.deleteCharacter(true));
    }
    expect(hiddenIn(ana!)).toBe(isCrdt() ? 0 : LIMIT);
    const [split, joined] = ["p: one\np:  two\np: end", "p: one two\np: end"];
    for (let i = 0; i < 40; i++) {
      undo(ana!);
      expect(shown(ana!)).toBe(split);
      undo(ana!);
      expect(shown(ana!)).toBe(joined);
    }
    for (let i = 0; i < 40; i++) {
      redo(ana!);
      expect(shown(ana!)).toBe(split);
      redo(ana!);
      expect(shown(ana!)).toBe(joined);
    }
  });

  test("after somebody deletes many lines at once", () => {
    const texts = Array.from({ length: 200 }, (_, i) => `line ${i}`);
    const peers = createPeers(() => $paragraphs(...texts));
    const [ana] = peers;
    const before = shownByAll(peers);
    update(ana!, () => $getRoot().select(1, 199).removeText());
    syncAll(peers);
    const after = shownByAll(peers);
    expect(after).toMatch(/^p: line 0\n(p:\n)?p: line 199$/);
    expect(hiddenIn(ana!)).toBeLessThanOrEqual(LIMIT);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(before);
    redo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(after);
  });
});

describe("Enter and Backspace", () => {
  test("a split keeps what somebody else types in both halves", () => {
    const peers = createPeers(() => $paragraphs("hello world"));
    const [ana, bob] = peers;
    editAt(ana!, "hello| world", (selection) => selection.insertParagraph());
    typeAt(bob!, "|hello world", "oh ");
    typeAt(bob!, "oh hello world|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: oh hello\np:  world!");
  });

  test("Enter at an end of a line leaves the line with its text", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob, ...rest] = peers;
    editAt(ana!, "one\n|two", (selection) => selection.insertParagraph());
    typeAt(bob!, "one\n|two", "<");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np:\np: <two");
    editAt(ana!, "one|\n\n<two", (selection) => selection.insertParagraph());
    typeAt(bob!, "one|\n\n<two", ">");
    syncAll([ana!, bob!, ...rest]);
    expect(shownByAll(peers)).toBe("p: one>\np:\np:\np: <two");
  });

  test("a join keeps what somebody else types in the second line", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\n|two", (selection) => selection.deleteCharacter(true));
    typeAt(bob!, "one\ntwo|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: onetwo!");
  });

  // It went because it was empty, and it is not. `@lexical/y` puts what is typed
  // at the start of the next line.
  test.each(["Intro||End", "|Intro|End", "Intro|End|"])(
    "an empty line that somebody deletes stays if somebody else types in it: %s",
    (lines) => {
      const texts = lines.split("|");
      const empty = texts.indexOf("");
      for (const isBackward of empty > 0 ? [true, false] : [false]) {
        if (!isBackward && empty === 2) continue;
        const peers = createPeers(() => $paragraphs(...texts));
        const [ana, bob] = peers;
        update(ana!, () => $line("").selectStart().deleteCharacter(isBackward));
        update(bob!, () => $line("").selectStart().insertText("hello"));
        syncAll(peers);
        const all = texts.map((text) => `p: ${text || "hello"}`).join("\n");
        expect(shownByAll(peers)).toBe(all);
      }
    },
  );

  test("two people who press Enter in the same place make two lines", () => {
    const peers = createPeers(() => $paragraphs("ab"));
    for (const peer of peers)
      editAt(peer, "a|b", (selection) => selection.insertParagraph());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a\np:\np: b");
  });

  test("two people who join the same lines join them once", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    for (const peer of peers)
      editAt(peer, "one\n|two\nthree", (selection) =>
        selection.deleteCharacter(true),
      );
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: onetwo\np: three");
  });

  test("a join and a split of the second line, at the same time", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\n|two", (selection) => selection.deleteCharacter(true));
    editAt(bob!, "one\nt|wo", (selection) => selection.insertParagraph());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: onet\np: wo");
  });
});

describe("deletes", () => {
  test("a line goes, and the others stay", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    update(ana!, () => $line("two").remove());
    typeAt(bob!, "one\ntwo\nthree|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: three!");
  });

  test("a selection over lines goes, with the lines inside it", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    editAt(ana!, "o[ne\ntwo\nth]ree", (selection) => selection.removeText());
    typeAt(bob!, "one\ntwo\nthree|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: oree!");
  });

  test("a line typed after the last one stays when that one goes", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    update(ana!, () => $line("two").remove());
    update(bob!, () => $getRoot().append($paragraph("three")));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: three");
  });

  test("everything goes", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    update(peers[0]!, () => $getRoot().clear());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("");
    update(peers[1]!, () => $paragraphs("new"));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: new");
  });
});

describe("everything goes from a long document", () => {
  const texts = Array.from({ length: 200 }, (_, i) => `line ${i}`);
  const all = texts.map((text) => `p: ${text}`);
  /** As Lexical does when somebody selects all and presses Backspace. */
  const $clear = () => $getRoot().select(0, 200).removeText();
  const $renew = () => $getRoot().clear().append($paragraph());

  test.each([
    ["a selection", $clear],
    ["a new paragraph", $renew],
    ["nothing is left", () => void $getRoot().clear()],
  ])("in one short message, and an undo gives it back: %s", (_, $edit) => {
    const peers = createPeers(() => {
      $paragraphs(...texts);
      $line("line 7")
        .getFirstChild()
        ?.replace($createTextNode("line 7").toggleFormat("bold"));
    });
    const [ana] = peers;
    const before = shownByAll(peers);
    update(ana!, $edit);
    expect(JSON.stringify(ana!.sent).length).toBeLessThan(isCrdt() ? 250 : 200);
    syncAll(peers);
    const after = shownByAll(peers);
    expect(after).toMatch(/^(p:)?$/);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(before);
    redo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(after);
  });

  test.each<[string, (peer: Peer) => void]>([
    [
      "types in a line",
      (x) => update(x, () => void $line("line 9").selectEnd().insertText("!")),
    ],
    [
      "deletes the first line",
      (x) => update(x, () => $line("line 0").remove()),
    ],
    [
      "deletes the last line",
      (x) => update(x, () => $line("line 199").remove()),
    ],
    [
      "deletes the first letter",
      (x) =>
        update(
          x,
          () => void $line("line 0").getAllTextNodes()[0]?.spliceText(0, 1, ""),
        ),
    ],
    [
      "joins the first two lines",
      (x) =>
        update(x, () => $line("line 1").selectStart().deleteCharacter(true)),
    ],
    [
      "joins the last two lines",
      (x) =>
        update(x, () => $line("line 199").selectStart().deleteCharacter(true)),
    ],
    [
      "splits the last line",
      (x) =>
        update(x, () => void $line("line 199").select(0, 0).insertParagraph()),
    ],
    ["does the same", (x) => update(x, $clear)],
  ])("while another person %s", (_, edit) => {
    for (const order of [0, 1]) {
      const peers = createPeers(() => $paragraphs(...texts));
      update(peers[order]!, $clear);
      edit(peers[1 - order]!);
      syncAll(peers);
      const left = shownByAll(peers).split("\n");
      expect(left.filter((line) => all.includes(line))).toStrictEqual([]);
      expect(left.length).toBeLessThan(4);
    }
  });
});

describe("moves", () => {
  test("a line that moves keeps what somebody else types in it", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    update(ana!, () => $getRoot().append($line("one")));
    typeAt(bob!, "one|\ntwo\nthree", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: two\np: three\np: one!");
  });

  test("two people who move the same line move it once", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    update(ana!, () => $getRoot().append($line("one")));
    update(bob!, () => $line("two").insertAfter($line("one")));
    syncAll(peers);
    const lines = shownByAll(peers).split("\n");
    expect(lines.toSorted()).toStrictEqual(["p: one", "p: three", "p: two"]);
  });

  test("a line that moves out of a selection that goes stays", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    update(ana!, () => $getRoot().append($line("two")));
    typeAt(ana!, "one\nthree\ntwo|", "!");
    update(bob!, () => $line("three").remove());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: two!");
  });

  test("a line that somebody else splits moves with both halves", () => {
    const peers = createPeers(() => $paragraphs("ab", "end"));
    const [ana, bob] = peers;
    editAt(ana!, "a|b\nend", (selection) => selection.insertParagraph());
    update(bob!, () => $getRoot().append($line("ab")));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: end\np: a\np: b");
  });

  // The join is lost: the line went to between the two that are one now.
  test("a line that moves to where somebody joins two lines", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    update(ana!, () => void $line("two").insertAfter($line("one")));
    editAt(bob!, "one\ntwo\n|three", (x) => x.deleteCharacter(true));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: two\np: one\np: three");
  });

  test("many lines side by side move at once", () => {
    const peers = createPeers(() => $paragraphs("1", "2", "3", "4", "5"));
    update(peers[0]!, () => $getRoot().append($line("1"), $line("2")));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: 3\np: 4\np: 5\np: 1\np: 2");
    update(peers[1]!, () => {
      const root = $getRoot();
      root.splice(0, 5, root.getChildren().reverse());
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: 2\np: 1\np: 5\np: 4\np: 3");
  });
});

test("a line break is in its line", () => {
  const peers = createPeers(() => $paragraphs("one"));
  const [ana, bob] = peers;
  editAt(ana!, "o|ne", (selection) => selection.insertLineBreak());
  typeAt(bob!, "one|", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: o⏎ne!");
});

test("the letters that the binding uses for itself are taken out of a text", () => {
  const peers = createPeers(() => undefined);
  const $edit = () => $paragraphs("a\uFDD0b\uFDD1c", "\uFDD2d\uFDD3e\uFDD4");
  peers[0]!.editor.update($edit, { discrete: true });
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a\uFFFDb\uFFFDc\np: \uFFFDd\uFFFDe\uFFFD");
});

test("the letter that stands for an object stays in a text", () => {
  const peers = createPeers(() => $paragraphs("a\uFFFCb"));
  typeAt(peers[0]!, "a\uFFFC|b", "!");
  editAt(peers[1]!, "[a\uFFFCb]", (x) => x.formatText("bold"));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: [bold]a\uFFFC!b[/]");
});

test("an emoji is never cut", () => {
  const peers = createPeers(() => $paragraphs("😀"));
  update(peers[0]!, () => {
    const line = $line("😀");
    if ($isElementNode(line))
      line.clear().append(...$paragraph("😁").getChildren());
  });
  typeAt(peers[1]!, "😀|", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: 😁!");
  // Lexical can: then the two halves are other letters.
  update(peers[0]!, () => {
    const [text] = $line("😁!").getAllTextNodes();
    text?.spliceText(1, 0, "x");
  });
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: \uD83Dx\uDE01!");
});

test.runIf(only("crdt", "ordered() deletes what is typed in a deleted range"))(
  "a line whose marks somebody deleted stays when it is empty",
  () => {
    const peers = createPeers(() => $paragraphs("ab"));
    const [ana, bob] = peers;
    update(ana!, () => void $line("ab").remove());
    typeAt(bob!, "a|b", "x");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: x");
    editAt(bob!, "[x]", (selection) => selection.removeText());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p:");
  },
);

test("a line without a START keeps its type when another END ends it", () => {
  const peers = createPeers(() => $paragraphs("x", "ab", "cd"));
  const [ana, bob] = peers;
  // One deletes the line that the other joins the next one to.
  update(ana!, () => void $line("x").remove());
  editAt(bob!, "x\n|ab\ncd", (selection) => selection.deleteCharacter(true));
  syncAll(peers);
  editAt(ana!, "ab\n|cd", (selection) => selection.deleteCharacter(true));
  update(ana!, () => {
    $line("abcd").replace($createHeadingNode("h1"), true);
  });
  editAt(ana!, "a[bcd]", (selection) => selection.insertText("new"));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("heading: anew");
});
