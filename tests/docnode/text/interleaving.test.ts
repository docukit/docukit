import { describe, expect, test } from "vitest";
import {
  type Person,
  atTheSamePlace,
  kinds,
  wayNames,
} from "./interleaving.js";
import { only } from "../../utils/mode.js";

// Words that people write at the same place at the same time do not mix: "abcd"
// and "wxyz" give "abcdwxyz" or "wxyzabcd", never "awbxcydz". Also if one of
// them wrote what is around them, a moment before.

const isWhole = (text: string) =>
  ["abcd", "wxyz"].every((word) => text.includes(word));

describe("words written at once", () => {
  describe.each(
    kinds.flatMap((kind) => [
      { kind, isOwn: false, of: "a third person" },
      { kind, isOwn: true, of: "one of them" },
    ]),
  )("$kind, in what $of wrote", ({ kind, isOwn }) => {
    const pairs = wayNames.flatMap((a) => wayNames.map((b) => [a, b] as const));

    test.each(pairs)("%s, and %s: none is cut", (a, b) => {
      for (const start of kind === "letters" ? ["", "[]"] : ["[]"]) {
        const people: Person[] = [
          [a, "abcd"],
          [b, "wxyz"],
        ];
        const ends = atTheSamePlace(kind, start, people, { isOwn });
        expect(ends.filter((end) => !isWhole(end))).toStrictEqual([]);
      }
    });

    test.each(wayNames)("three people, %s: none is cut", (way) => {
      const people: Person[] = [
        [way, "abcd"],
        [way, "wxyz"],
        [way, "1234"],
      ];
      const ends = atTheSamePlace(kind, "[]", people, { isOwn });
      const cut = ends.filter((end) => !isWhole(end) || !end.includes("1234"));
      expect(cut).toStrictEqual([]);
    });
  });
});

describe.runIf(only("ordered", "in crdt() they never mix"))(
  "the accepted case",
  () => {
    test("words written backwards mix if the server gets a letter of each in turns", () => {
      const ends = atTheSamePlace(
        "letters",
        "[]",
        [
          ["backwards", "abcd"],
          ["backwards", "wxyz"],
        ],
        { isLive: true },
      );
      expect(ends).toContain("[waxbyczd]");
    });
  },
);
