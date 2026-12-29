import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  $isTableNode,
  $isTableRowNode,
  TableCellNode,
  TableNode,
  TableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isParagraphNode,
  UNDO_COMMAND,
} from "lexical";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  $paragraphAt,
  $textAt,
  createPeers,
  paragraphsOf,
  sync,
  update,
  type Peer,
} from "../utils.js";

// One person edits, another edits in the same place, and the first one undoes:
// what the other wrote stays. Both are online.

const $paragraph = (text: string) =>
  $createParagraphNode().append($createTextNode(text));

/**
 * What both editors show after `$ana`, `$bob` and an undo of Ana, who did
 * `$before` in another step.
 */
function afterUndo($ana: () => void, $bob: () => void, $before?: () => void) {
  const peers = createPeers(
    () => {
      const root = $getRoot().clear();
      root.append(...["Intro", "Pack light", "End"].map($paragraph));
    },
    2,
    [TableNode, TableRowNode, TableCellNode],
    { undo: true },
  );
  const [ana, bob] = peers as [Peer, Peer];
  if ($before) {
    update(ana, $before);
    sync(peers);
    vi.setSystemTime(Date.now() + 1000);
  }
  update(ana, $ana);
  sync(peers);
  update(bob, $bob);
  sync(peers);
  ana.editor.dispatchCommand(UNDO_COMMAND, undefined);
  sync(peers);
  expect(ana.doc.toJSON()).toStrictEqual(bob.doc.toJSON());
  return peers as [Peer, Peer];
}

/** Toggles the bold of the first word of the second paragraph. */
function $bold(isBold: boolean) {
  const selection = $textAt(1).select(0, 4);
  selection.setFormat(isBold ? 1 : 0);
  selection.formatText("bold");
}

afterEach(() => void vi.useRealTimers());

describe("an undo keeps what another person", () => {
  test.each<[string, () => void, () => void, string[]]>([
    [
      "wrote in the new line",
      () => $paragraphAt(1).insertAfter($paragraph("Hats")),
      () => $textAt(2).spliceText(4, 0, " and shoes"),
      ["Intro", "Pack light", " and shoes", "End"],
    ],
    [
      "wrote after an Enter",
      () => $textAt(1).select(4, 4).insertParagraph(),
      () => $textAt(2).spliceText(6, 0, ", really"),
      ["Intro", "Pack light, really", "End"],
    ],
    [
      "wrote between the letters",
      () => $textAt(1).spliceText(4, 0, "abcd"),
      () => $textAt(1).spliceText(6, 0, "XX"),
      ["Intro", "PackXX light", "End"],
    ],
    [
      "took out of bold",
      () => $bold(false),
      () => $bold(true),
      ["Intro", "Pack light", "End"],
    ],
  ])("%s", (_, $ana, $bob, expected) => {
    for (const peer of afterUndo($ana, $bob))
      expect(paragraphsOf(peer)).toStrictEqual(expected);
  });

  // Lexical joins the texts again: the letters go to the one that the undo deletes.
  test("took out of bold, also if the first one wrote it", () => {
    const peers = afterUndo(
      () => $bold(false),
      () => $bold(true),
      () => $textAt(1).spliceText(5, 5, "heavy"),
    );
    for (const peer of peers)
      expect(paragraphsOf(peer)).toStrictEqual(["Intro", "Pack heavy", "End"]);
  });

  test("wrote in a cell of the new table, with its other cells", () => {
    const $table = () => {
      const table = $getRoot().getChildAtIndex(2);
      if (!$isTableNode(table)) throw new Error("No table");
      return table;
    };
    const peers = afterUndo(
      () => {
        const row = $createTableRowNode();
        for (let i = 0; i < 2; i++)
          row.append($createTableCellNode().append($createParagraphNode()));
        $paragraphAt(1).insertAfter($createTableNode().append(row));
      },
      () => {
        const line = $table().getLastDescendant();
        if (!$isParagraphNode(line)) throw new Error("No line");
        line.append($createTextNode("Hats"));
      },
    );
    const $cells = () => {
      const row = $table().getFirstChild();
      if (!$isTableRowNode(row)) throw new Error("No row");
      return row.getChildren().map((cell) => cell.getTextContent());
    };
    for (const { editor } of peers)
      expect(editor.read($cells)).toStrictEqual(["", "Hats"]);
  });
});
