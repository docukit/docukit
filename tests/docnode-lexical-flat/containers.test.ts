import {
  $createTableCellNode,
  $createTableRowNode,
  $insertTableRowAtNode,
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  type TableNode,
} from "@lexical/table";
import {
  $create,
  $createTextNode,
  $getRoot,
  $isElementNode,
  ElementNode,
  type LexicalNode,
} from "lexical";
import { describe, expect, test } from "vitest";
import { only } from "../utils/mode.js";
import {
  $line,
  $list,
  $paragraph,
  $table,
  createPeers,
  editAt,
  shownByAll,
  syncAll,
  typeAt,
  undo,
  update,
  type Peer,
} from "./utils.js";

// Each element that holds blocks has its lines in a text of its own, and its
// place is a line of the text that it is in: a table, a row, a cell.

/** The first table of the editor. */
function $first(): TableNode {
  const table = $getRoot().getChildren().find($isTableNode);
  if (!table) throw new Error("No table");
  return table;
}

const $row = (index: number) => {
  const row = $first().getChildAtIndex(index);
  if (!$isTableRowNode(row)) throw new Error(`No row ${index}`);
  return row;
};

const $newRow = (...texts: string[]) =>
  $createTableRowNode().append(
    ...texts.map((text) => $createTableCellNode().append($paragraph(text))),
  );

/** The text of each cell, by row. */
const cells = (peer: Peer) => {
  shownByAll([peer]);
  return peer.editor.getEditorState().read(() =>
    $first()
      .getChildren()
      .filter($isTableRowNode)
      .map((row) =>
        row
          .getChildren()
          .map((cell) => cell.getTextContent())
          .join(" "),
      ),
  );
};

const allCells = (peers: readonly Peer[]) => {
  shownByAll(peers);
  return cells(peers[0]!);
};

const $square = () =>
  $getRoot().append(
    $table([
      ["a", "b"],
      ["c", "d"],
    ]),
    $paragraph("end"),
  );

describe("two people at the same time", () => {
  test("type in two cells, and in the same one", () => {
    const peers = createPeers($square);
    typeAt(peers[0]!, "a|\nb\nc\nd\nend", "1");
    typeAt(peers[1]!, "|a\nb\nc\nd\nend", "2");
    typeAt(peers[1]!, "2a\nb\nc\nd|\nend", "3");
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["2a1 b", "c d3"]);
  });

  test("add a row, and a column", () => {
    const peers = createPeers($square);
    update(peers[0]!, () => void $row(0).insertAfter($newRow("e", "f")));
    update(peers[1]!, () => {
      for (const row of $first().getChildren().filter($isTableRowNode))
        row.append($createTableCellNode().append($paragraph("+")));
    });
    syncAll(peers);
    // The table repairs nothing of what others did: the new row has no `+`.
    expect(allCells(peers)).toStrictEqual(["a b +", "e f", "c d +"]);
  });

  test("add a row in the same place: there are two", () => {
    const peers = createPeers($square);
    update(peers[0]!, () => void $row(0).insertAfter($newRow("e", "f")));
    update(peers[1]!, () => void $row(0).insertAfter($newRow("g", "h")));
    syncAll(peers);
    const rows = allCells(peers);
    expect(rows).toHaveLength(4);
    expect(rows).toStrictEqual(expect.arrayContaining(["e f", "g h"]));
  });

  test("one deletes a row, and the other types in another one", () => {
    const peers = createPeers($square);
    update(peers[0]!, () => $row(0).remove());
    typeAt(peers[1]!, "a\nb\nc|\nd\nend", "!");
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["c! d"]);
  });

  test("one deletes the table, and the other types in it: it goes", () => {
    const peers = createPeers($square);
    update(peers[0]!, () => $first().remove());
    typeAt(peers[1]!, "a\nb\nc|\nd\nend", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: end");
  });

  test("one moves the table, and the other types in it and adds a row", () => {
    const peers = createPeers($square);
    update(peers[0]!, () => void $line("end").insertAfter($first()));
    typeAt(peers[1]!, "a\nb\nc|\nd\nend", "!");
    update(peers[1]!, () => void $row(1).insertAfter($newRow("e", "f")));
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["a b", "c! d", "e f"]);
    expect(shownByAll(peers).startsWith("p: end")).toBe(true);
  });

  describe("each one moves a table into the other one", () => {
    const $swap = (peers: readonly Peer[]) => {
      update(peers[0]!, () => {
        const [, other] = $getRoot().getChildren();
        if (other) $line("a").insertAfter(other);
      });
      update(peers[1]!, () => void $line("b").insertAfter($first()));
      syncAll(peers);
    };
    const $tables = () =>
      $getRoot().append($table([["a"]]), $table([["b"]]), $paragraph("end"));

    test("none of them is in the document", () => {
      const peers = createPeers($tables);
      $swap(peers);
      expect(shownByAll(peers)).toBe("p: end");
      typeAt(peers[0]!, "end|", "!");
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: end!");
    });

    test.runIf(
      only("crdt", "ordered() puts it next to the other one, which is in it"),
    )("an undo of one of them gives both back", () => {
      const peers = createPeers($tables);
      $swap(peers);
      undo(peers[1]!);
      syncAll(peers);
      const text = shownByAll(peers);
      expect(text).toContain("p: a");
      expect(text).toContain("p: b");
    });
  });

  test("they move two rows", () => {
    const peers = createPeers(() =>
      $getRoot().append($table([["a"], ["b"], ["c"]])),
    );
    update(peers[0]!, () => void $row(2).insertAfter($row(0)));
    update(peers[1]!, () => void $row(0).insertBefore($row(2)));
    typeAt(peers[1]!, "c\na\nb|", "!");
    syncAll(peers);
    const rows = allCells(peers);
    expect(rows.toSorted()).toStrictEqual(["a", "b!", "c"]);
  });

  test("they change two props of a cell", () => {
    const peers = createPeers($square);
    const $cell = () => {
      const cell = $row(0).getFirstChild();
      if (!$isTableCellNode(cell)) throw new Error("No cell");
      return cell;
    };
    update(peers[0]!, () => void $cell().setBackgroundColor("red"));
    update(peers[1]!, () => void $cell().setVerticalAlign("middle"));
    syncAll(peers);
    shownByAll(peers);
    peers[0]!.editor.getEditorState().read(() => {
      expect($cell().getBackgroundColor()).toBe("red");
      expect($cell().getVerticalAlign()).toBe("middle");
    });
  });
});

test("a cell with several lines, a list, and a table in it", () => {
  const peers = createPeers(() => {
    const table = $table([["a", "b"]]);
    table
      .getFirstDescendant()
      ?.getParentOrThrow()
      .insertAfter($list("bullet", "x", "  y"))
      .insertAfter($table([["in"]]));
    $getRoot().append(table, $paragraph("end"));
  });
  typeAt(peers[0]!, "a\nx\ny\nin|\nb\nend", "ner");
  editAt(peers[1]!, "a\nx|\ny\nin\nb\nend", (x) => x.insertParagraph());
  syncAll(peers);
  expect(shownByAll(peers)).toBe(
    [
      "table:",
      "  tablerow:",
      "    tablecell:",
      "      p: a",
      "      bullet:",
      "        1. x",
      "        2.",
      "        bullet:",
      "          1. y",
      "      table:",
      "        tablerow:",
      "          tablecell:",
      "            p: inner",
      "    tablecell:",
      "      p: b",
      "p: end",
    ].join("\n"),
  );
});

test("the first line of a document can be a table, and go", () => {
  const peers = createPeers(() => $getRoot().append($table([["a"]])));
  update(peers[0]!, () => void $first().replace($paragraph("b")));
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: b");
  update(peers[1]!, () => void $line("b").insertBefore($table([["c"]])));
  syncAll(peers);
  expect(cells(peers[0]!)).toStrictEqual(["c"]);
});

/** An element that its class says nothing about: a box. */
class BoxNode extends ElementNode {
  override $config() {
    return this.config("box", { extends: ElementNode });
  }
}

const $box = () =>
  $getRoot()
    .getChildren()
    .find((x) => x instanceof BoxNode)!;

describe("an element that its class says nothing about", () => {
  const nodes = [BoxNode];

  test("has letters", () => {
    const peers = createPeers(
      () =>
        $getRoot().append(
          $create(BoxNode).append($createTextNode("in")),
          $paragraph("out"),
        ),
      { nodes },
    );
    typeAt(peers[0]!, "in|\nout", "1");
    typeAt(peers[1]!, "|in\nout", "2");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("box: 2in1\np: out");
  });

  test("has blocks", () => {
    const peers = createPeers(
      () =>
        $getRoot().append(
          $create(BoxNode).append($paragraph("one"), $paragraph("two")),
        ),
      { nodes },
    );
    editAt(peers[0]!, "one|\ntwo", (selection) => selection.insertParagraph());
    typeAt(peers[1]!, "one\ntwo|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("box:\n  p: one\n  p:\n  p: two!");
  });

  test("goes from letters to blocks, while the other types in it", () => {
    const peers = createPeers(
      () => $getRoot().append($create(BoxNode).append($createTextNode("in"))),
      { nodes },
    );
    update(peers[0]!, () => {
      const box = $box();
      if ($isElementNode(box))
        box.splice(0, 1, [$paragraph("one"), $paragraph("two")]);
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("box:\n  p: one\n  p: two");
    typeAt(peers[1]!, "one\ntwo|", "!");
    update(peers[0]!, () => {
      const box = $box();
      if ($isElementNode(box)) box.clear().append($createTextNode("out"));
    });
    syncAll(peers);
    expect(shownByAll(peers)).toContain("out");
  });

  test("is empty, and one types in it while the other puts a table there", () => {
    const peers = createPeers(() => $getRoot().append($create(BoxNode)), {
      nodes,
    });
    const append = (peer: Peer, $make: () => LexicalNode) =>
      update(peer, () => {
        const box = $box();
        if ($isElementNode(box)) box.append($make());
      });
    append(peers[0]!, () => $createTextNode("one"));
    append(peers[1]!, () => $table([["two"]]));
    syncAll(peers);
    // The letters are a line now, which all of them can edit.
    const both = shownByAll(peers);
    expect(both).toContain("  p: one");
    expect(both).toContain("            p: two".slice(4));
    const at = both.indexOf("one") < both.indexOf("two");
    typeAt(peers[1]!, at ? "one|\ntwo" : "two\none|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(both.replace("one", "one!"));
  });

  test("is empty, and both fill it", () => {
    const peers = createPeers(() => $getRoot().append($create(BoxNode)), {
      nodes,
    });
    expect(shownByAll(peers)).toBe("box:");
    update(peers[0]!, () => {
      const box = $box();
      if ($isElementNode(box)) box.append($createTextNode("one"));
    });
    update(peers[1]!, () => {
      const box = $box();
      if ($isElementNode(box)) box.append($createTextNode("two"));
    });
    syncAll(peers);
    const shown = shownByAll(peers);
    expect(shown).toContain("one");
    expect(shown).toContain("two");
  });
});

test("a container that moves into another one goes with what is in it", () => {
  const peers = createPeers(() =>
    $getRoot().append($table([["a"]]), $table([["b"]])),
  );
  update(peers[0]!, () => {
    const [first, second] = $getRoot().getChildren();
    const cell = $isElementNode(first) ? $row(0).getFirstChild() : null;
    if ($isTableCellNode(cell) && second) cell.append(second);
  });
  typeAt(peers[1]!, "a\nb|", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe(
    [
      "table:",
      "  tablerow:",
      "    tablecell:",
      "      p: a",
      "      table:",
      "        tablerow:",
      "          tablecell:",
      "            p: b!",
    ].join("\n"),
  );
});

describe("one merges two cells, and the other deletes the second row", () => {
  const $cell = (row: number, index: number) => {
    const cell = $row(row).getChildAtIndex(index);
    if (!$isTableCellNode(cell)) throw new Error("No cell");
    return cell;
  };
  const $merge = () => {
    $cell(0, 0).setRowSpan(2);
    $cell(1, 0).remove();
  };
  const span = ({ editor }: Peer) =>
    editor.read(() => $cell(0, 0).getRowSpan());

  const merged = () => {
    const peers = createPeers($square);
    update(peers[0]!, $merge);
    update(peers[1]!, () => $row(1).remove());
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["a b"]);
    return peers;
  };

  test("the cell goes over the rows that there are", () => {
    expect(merged().map(span)).toStrictEqual([1, 1]);
  });

  test("the row comes back with an undo, and the cell goes over it", () => {
    const peers = merged();
    undo(peers[1]!);
    syncAll(peers);
    expect(peers.map(span)).toStrictEqual([2, 2]);
    shownByAll(peers);
  });

  test("the commands of a table work, and the new row has all its cells", () => {
    const peers = merged();
    update(peers[1]!, () => void $insertTableRowAtNode($cell(0, 0)));
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["a b", " "]);
    expect(peers.map(span)).toStrictEqual([1, 1]);
    undo(peers[1]!);
    syncAll(peers);
    expect(allCells(peers)).toStrictEqual(["a b"]);
  });

  test("a cell over three rows that are two now", () => {
    const peers = createPeers(() =>
      $getRoot().append($table([["a", "b"], ["c"], ["d"]])),
    );
    update(peers[0]!, () => void $cell(0, 0).setRowSpan(3));
    update(peers[1]!, () => $row(1).remove());
    syncAll(peers);
    expect(peers.map(span)).toStrictEqual([2, 2]);
    // An edit of something else of the cell leaves the rows as they are.
    update(peers[0]!, () => void $cell(0, 0).setBackgroundColor("red"));
    syncAll(peers);
    undo(peers[1]!);
    syncAll(peers);
    expect(peers.map(span)).toStrictEqual([3, 3]);
    shownByAll(peers);
  });
});
