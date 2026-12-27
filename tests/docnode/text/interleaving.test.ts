import { describe, expect, test } from "vitest";
import { atTheSamePlace, kinds, wayNames } from "./interleaving.js";
import {
  batchesOf,
  first,
  modes,
  orderedServer,
  paragraph,
  texts,
} from "./utils.js";

// Words that people write at the same place at the same time do not mix: "abcd"
// and "wxyz" give "abcdwxyz" or "wxyzabcd", never "awbxcydz".

const isWhole = (text: string) =>
  ["abcd", "wxyz"].every((word) => text.includes(word));

describe.each(modes)("words written at once in %s", (_, isCrdt) => {
  describe.each(kinds)("%s", (kind) => {
    const pairs = wayNames.flatMap((a) => wayNames.map((b) => [a, b] as const));

    test.each(pairs)("%s, and %s: none is cut", (a, b) => {
      for (const start of kind === "letters" ? ["", "[]"] : ["[]"]) {
        const ends = atTheSamePlace(isCrdt, kind, start, [
          [a, "abcd"],
          [b, "wxyz"],
        ]);
        expect(ends.filter((end) => !isWhole(end))).toStrictEqual([]);
      }
    });

    test.each(wayNames)("three people, %s: none is cut", (way) => {
      const ends = atTheSamePlace(isCrdt, kind, "[]", [
        [way, "abcd"],
        [way, "wxyz"],
        [way, "1234"],
      ]);
      const cut = ends.filter((end) => !isWhole(end) || !end.includes("1234"));
      expect(cut).toStrictEqual([]);
    });
  });
});

// The accepted cases.

test("ordered(): words written backwards mix if the server gets a letter of each in turns", () => {
  const ends = atTheSamePlace(
    false,
    "letters",
    "[]",
    [
      ["backwards", "abcd"],
      ["backwards", "wxyz"],
    ],
    true,
  );
  expect(ends).toContain("[waxbyczd]");
});

test("crdt(): a word goes between two that another person typed at the same place", () => {
  const { replica, edit } = orderedServer((doc) => paragraph(doc), true);
  const [ana, bob, end] = [replica(), replica(), replica()];
  const hello = batchesOf(ana, () => first(ana).state.body.insert(0, "hello "));
  for (const batch of hello) bob.applyOperations(batch);
  const byAna = edit(ana, (doc) => {
    first(doc).state.body.insert(6, "world");
    doc.forceCommit();
    first(doc).state.body.insert(6, "big ");
  });
  const byBob = edit(bob, (doc) => first(doc).state.body.insert(6, "blue "));
  for (const batch of [...hello, ...byAna, ...byBob])
    end.applyOperations(batch);
  end.forceCommit();
  expect(texts(end)).toStrictEqual(["hello big blue world"]);
});
