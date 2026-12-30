import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $setSelection,
  FOCUS_COMMAND,
  createEditor,
  type LexicalEditor,
  type RangeSelection,
} from "lexical";
import { describe, expect, test, vi } from "vitest";
import {
  syncPresence,
  updatePresence,
  type KeyBinding,
  type PresenceSelection,
  type PresenceUser,
} from "@docukit/docnode-lexical";
import {
  createLexicalDoc,
  createParagraphPeers,
  drawnCursorOf,
  editAt,
  nameOf,
  presenceOf,
  select,
  syncTo,
} from "../utils.js";

const DEFAULT_COLORS = [
  "#2563eb",
  "#16a34a",
  "#db2777",
  "#9333ea",
  "#ea580c",
  "#0891b2",
  "#4f46e5",
  "#dc2626",
  "#0d9488",
  "#7c3aed",
  "#ca8a04",
  "#0284c7",
];

function createPresenceEditor(): {
  editor: LexicalEditor;
  keyBinding: KeyBinding;
} {
  const editor = createEditor({
    namespace: "PresenceTest",
    onError: (error) => {
      throw error;
    },
  });

  let lineKey = "";
  editor.update(
    () => {
      const root = $getRoot();
      const paragraph = $createParagraphNode();
      const text = $createTextNode("hello");
      const textKey = text.getKey();
      lineKey = paragraph.getKey();
      paragraph.append(text);
      root.clear();
      root.append(paragraph);

      const selection = $createRangeSelection();
      selection.anchor.set(textKey, 1, "text");
      selection.focus.set(textKey, 4, "text");
      $setSelection(selection);
    },
    { discrete: true },
  );

  return {
    editor,
    keyBinding: {
      lexicalKeyToDocNodeId: new Map([[lineKey, "docnode-line"]]),
      docNodeIdToLexicalKey: new Map([["docnode-line", lineKey]]),
    },
  };
}

function readPresence(user?: PresenceUser): PresenceSelection | undefined {
  const { editor, keyBinding } = createPresenceEditor();
  let presence: PresenceSelection | undefined;
  const cleanup = syncPresence(editor, keyBinding, createLexicalDoc(), {
    setPresence: (selection) => {
      presence = selection;
    },
    user,
  });

  editor.dispatchCommand(FOCUS_COMMAND, new FocusEvent("focus"));
  cleanup?.();

  return presence;
}

describe("presence defaults", () => {
  test("does not enable presence when setPresence is omitted", () => {
    const { editor, keyBinding } = createPresenceEditor();
    const cleanup = syncPresence(editor, keyBinding, createLexicalDoc());

    expect(cleanup).toBeUndefined();
  });

  test("uses Anonymous and a random curated color by default", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const presence = readPresence();

    expect(presence).toMatchObject({
      anchor: { key: "docnode-line", offset: 1 },
      focus: { key: "docnode-line", offset: 4 },
      name: "Anonymous",
    });
    expect(DEFAULT_COLORS).toContain(presence?.color);
    expect(random).toHaveBeenCalled();
    random.mockRestore();
  });

  test("keeps a provided name and fills in a deterministic color", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const firstPresence = readPresence({ name: "Ada" });

    random.mockReturnValue(0.9);
    const secondPresence = readPresence({ name: "Ada" });

    expect(firstPresence).toMatchObject({
      anchor: { key: "docnode-line", offset: 1 },
      focus: { key: "docnode-line", offset: 4 },
      name: "Ada",
    });
    expect(DEFAULT_COLORS).toContain(firstPresence?.color);
    expect(secondPresence?.color).toBe(firstPresence?.color);
    random.mockRestore();
  });

  test("keeps a provided color and fills in the default name", () => {
    expect(readPresence({ color: "#123456" })).toStrictEqual({
      anchor: { key: "docnode-line", offset: 1 },
      color: "#123456",
      focus: { key: "docnode-line", offset: 4 },
      name: "Anonymous",
    });
  });
});

const type = (text: string) => (selection: RangeSelection) =>
  selection.insertText(text);

describe("remote cursors by their letters", () => {
  test("a cursor stays in place while a third person types before it", () => {
    const [owner, viewer, other] = createParagraphPeers(["Hello world"], 3, {
      presence: true,
    });
    select(owner!, "Hello wor|ld");
    const sent = presenceOf(owner!)!;
    expect(sent.anchor).toMatchObject({ offset: 9 });
    editAt(other!, "|Hello world", type("Oh, "));
    syncTo(other!, viewer!);

    // The owner did not send its cursor again: the viewer finds it by its
    // letters. A cursor whose letters are gone is its node and offset.
    const { prev, next, ...point } = sent.anchor;
    expect([prev, next]).toStrictEqual([
      expect.any(String),
      expect.any(String),
    ]);
    const lost = { ...point, prev: "gone.1", next: "gone.2" };
    const fresh = { ...point, offset: 13 };
    updatePresence(viewer!.editor, {
      owner: { ...sent, name: "Owner", color: "#000" },
      lost: { anchor: lost, focus: lost, name: "Lost", color: "#000" },
      fresh: { anchor: fresh, focus: fresh, name: "Fresh", color: "#000" },
    });
    expect(drawnCursorOf(viewer!, "Owner")).toStrictEqual(
      drawnCursorOf(viewer!, "Fresh"),
    );
    expect(drawnCursorOf(viewer!, "Lost")).not.toStrictEqual(
      drawnCursorOf(viewer!, "Fresh"),
    );
  });
});

describe("a remote cursor is drawn", () => {
  /** A peer that shows the cursor of Ada at the end of each of `lines`. */
  const showing = (lines: string[], style?: (root: HTMLElement) => void) => {
    const [viewer, ...owners] = createParagraphPeers(lines, lines.length + 1, {
      presence: true,
    });
    const presence = lines.map((_, index) => {
      const marked = lines.map((line, i) => (i === index ? `${line}|` : line));
      select(owners[index]!, marked.join("\n"));
      return [
        `Line ${index}`,
        {
          ...presenceOf(owners[index]!)!,
          name: `Line ${index}`,
          color: "#000",
        },
      ] as const;
    });
    style?.(viewer!.editor.getRootElement()!);
    updatePresence(viewer!.editor, Object.fromEntries(presence));
    return viewer!;
  };

  test("with its name in the page, also in the first line", () => {
    const viewer = showing(["one", "two", "three"]);
    const parent = viewer.editor.getRootElement()!.parentElement!;
    const { top } = parent.getBoundingClientRect();
    for (const name of ["Line 0", "Line 2"])
      expect(nameOf(viewer, name).top).toBeGreaterThanOrEqual(top);
  });

  test("with its name over it if it does not fit under it", () => {
    const viewer = showing(["one"], (root) => {
      root.querySelector("p")!.style.margin = "0";
      root.parentElement!.style.paddingTop = "17px";
    });
    const parent = viewer.editor.getRootElement()!.parentElement!;
    const { bottom } = parent.getBoundingClientRect();
    expect(nameOf(viewer, "Line 0").top).toBeLessThan(bottom);
  });

  test("in its place when the editor changes its size", async () => {
    const viewer = showing(["some words that go to another line"]);
    const root = viewer.editor.getRootElement()!;
    const wide = drawnCursorOf(viewer, "Line 0");
    root.style.width = "60px";
    await expect
      .poll(() => drawnCursorOf(viewer, "Line 0"))
      .not.toStrictEqual(wide);
  });
});
