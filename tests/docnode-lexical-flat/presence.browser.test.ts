import {
  syncLexicalWithDoc,
  updatePresence,
  type PresenceSelection,
  type PresenceUser,
} from "@docukit/docnode-lexical-flat";
import { BLUR_COMMAND, FOCUS_COMMAND, TextNode } from "lexical";
import { describe, expect, test, vi } from "vitest";
import {
  $line,
  $paragraphs,
  $select,
  createPeers,
  cursorOf,
  editAt,
  presenceOf,
  selected,
  syncAll,
  typeAt,
  update,
  type Peer,
} from "./utils.js";

const select = (peer: Peer, marked: string) =>
  update(peer, () => void $select(marked));

const inPage = (count: number) => ({ count, isInPage: true });

describe("who somebody is for the others", () => {
  /** What an editor with "hello" sends for `user`. */
  function sentOf(user?: PresenceUser) {
    const [ana] = createPeers(() => $paragraphs("hello"), { count: 1 });
    ana!.unbind();
    let sent: PresenceSelection | undefined;
    const unbind = syncLexicalWithDoc(ana!.editor, ana!.doc, {
      setPresence: (selection) => {
        sent = selection;
      },
      user,
    });
    select(ana!, "h[ell]o");
    ana!.editor.dispatchCommand(FOCUS_COMMAND, new FocusEvent("focus"));
    unbind();
    return sent;
  }

  test("without a name, Anonymous with any color", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const first = sentOf();
    random.mockReturnValue(0.9);
    const second = sentOf();
    random.mockRestore();
    expect(first).toMatchObject({
      anchor: { offset: 1 },
      focus: { offset: 4 },
      name: "Anonymous",
    });
    expect(first?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(second?.color).not.toBe(first?.color);
  });

  test("the color goes with the name", () => {
    const [first, second] = [sentOf({ name: "Ada" }), sentOf({ name: "Ada" })];
    expect(first?.name).toBe("Ada");
    expect(first?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(second?.color).toBe(first?.color);
    expect(sentOf({ name: "Bob" })?.color).not.toBe(first?.color);
  });

  test("their own color stays", () => {
    const sent = sentOf({ color: "#123456" });
    expect(sent).toMatchObject({ name: "Anonymous", color: "#123456" });
  });
});

test("the selection is sent when it changes, and not without the focus", () => {
  const [ana] = createPeers(() => $paragraphs("hello"), inPage(1));
  select(ana!, "hel|lo");
  expect(ana!.presence).toBeUndefined();
  ana!.editor.getRootElement()?.focus();
  const first = presenceOf(ana!);
  expect(first.anchor).toMatchObject({ offset: 3 });
  // The same one is not sent again.
  expect(presenceOf(ana!)).toBe(first);
  select(ana!, "hell|o");
  expect(ana!.presence?.anchor).toMatchObject({ offset: 4 });
  ana!.editor.getRootElement()?.blur();
  ana!.editor.dispatchCommand(BLUR_COMMAND, new FocusEvent("blur"));
  expect(ana!.presence).toBeUndefined();
});

describe("the cursor of another person", () => {
  test("stays in place while a third one types before it", () => {
    const peers = createPeers(() => $paragraphs("Hello world"), inPage(3));
    const [owner, viewer, other] = peers;
    select(owner!, "Hello wor|ld");
    const { anchor, focus } = presenceOf(owner!);
    typeAt(other!, "|Hello world", "Oh, ");
    syncAll([viewer!, other!]);
    // The owner did not send it again: the viewer finds it by its letters.
    // One whose letters are gone is its line and offset.
    const { prev, next, ...place } = anchor;
    expect([prev, next]).toStrictEqual([
      expect.any(String),
      expect.any(String),
    ]);
    const lost = { ...place, prev: "gone.1", next: "gone.2" };
    const fresh = { ...place, offset: 13 };
    const color = "#000000";
    updatePresence(viewer!.editor, {
      owner: { anchor, focus, name: "Owner", color },
      lost: { anchor: lost, focus: lost, name: "Lost", color },
      fresh: { anchor: fresh, focus: fresh, name: "Fresh", color },
    });
    const { box } = cursorOf(viewer!, "Owner")!;
    expect(box).toStrictEqual(cursorOf(viewer!, "Fresh")?.box);
    expect(box).not.toStrictEqual(cursorOf(viewer!, "Lost")?.box);
  });

  /** An editor with `lines` that shows Ada, who selects what `marked` says. */
  const showing = (marked: string, style?: (root: HTMLElement) => void) => {
    const lines = marked.replace(/[|[\]]/g, "").split("\n");
    const [viewer, ada] = createPeers(() => $paragraphs(...lines), inPage(2));
    select(ada!, marked);
    const { anchor, focus } = presenceOf(ada!);
    style?.(viewer!.editor.getRootElement()!);
    updatePresence(viewer!.editor, {
      ada: { anchor, focus, name: "Ada", color: "#000000" },
    });
    return viewer!;
  };

  const lineIn = ({ editor }: Peer, text: string) =>
    [...editor.getRootElement()!.querySelectorAll("p")]
      .find((line) => line.textContent === text)!
      .getBoundingClientRect();

  test("is in its line, with a name that the page has room for", () => {
    for (const marked of ["one|\ntwo\nthree", "one\ntwo\nthree|"]) {
      const viewer = showing(marked);
      const page = viewer.editor.getRootElement()!.parentElement!;
      const text = marked.split("\n").find((line) => line.includes("|"))!;
      const line = lineIn(viewer, text.replace("|", ""));
      const { box, name } = cursorOf(viewer, "Ada")!;
      expect(box.top).toBeGreaterThanOrEqual(line.top);
      expect(box.bottom).toBeLessThanOrEqual(line.bottom);
      expect(name.top).toBeGreaterThanOrEqual(page.getBoundingClientRect().top);
    }
  });

  test("has its name over it if there is no room under it", () => {
    const viewer = showing("one|", (root) => {
      root.querySelector("p")!.style.margin = "0";
      root.parentElement!.style.paddingTop = "17px";
    });
    const { box, name } = cursorOf(viewer, "Ada")!;
    expect(name.top).toBeLessThan(box.top);
  });

  test("goes where its letters go", async () => {
    const viewer = showing("some words that go to another li|ne");
    const wide = cursorOf(viewer, "Ada")!.box;
    viewer.editor.getRootElement()!.style.width = "60px";
    await expect
      .poll(() => cursorOf(viewer, "Ada")!.box)
      .not.toStrictEqual(wide);
    const narrow = cursorOf(viewer, "Ada")!.box;
    update(viewer, () => $line("some words that go to another line").clear());
    expect(cursorOf(viewer, "Ada")?.box).not.toStrictEqual(narrow);
  });

  test("goes when they leave", () => {
    const viewer = showing("one [two\nthree] four");
    expect(cursorOf(viewer, "Ada")).toBeDefined();
    updatePresence(viewer.editor, {});
    expect(cursorOf(viewer, "Ada")).toBeUndefined();
  });

  test("goes with the binding", () => {
    const viewer = showing("one [two\nthree] four");
    const page = viewer.editor.getRootElement()!.parentElement!;
    expect(page.childElementCount).toBe(2);
    viewer.unbind();
    expect(page.childElementCount).toBe(1);
  });
});

test("a change that moves the caret runs no transform", () => {
  const peers = createPeers(() => $paragraphs("HELLO"), inPage(2));
  const [ana, bob] = peers;
  // It would show another text than the document.
  ana!.editor.registerNodeTransform(TextNode, (node) => {
    const text = node.getTextContent();
    if (text !== text.toUpperCase()) node.setTextContent(text.toUpperCase());
  });
  select(ana!, "HEL|LO");
  editAt(bob!, "|HELLO", (selection) => selection.insertText("oh "));
  syncAll(peers);
  expect(selected(ana!)).toBe("oh HEL|LO");
});
