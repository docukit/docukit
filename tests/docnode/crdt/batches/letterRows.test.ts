import { type Doc } from "@docukit/docnode";
import { _INTERNAL_decodeCrdtOperations as decode } from "@docukit/docnode/internal";
import { describe, expect, test } from "vitest";
import { batch } from "../utils.js";
import { exchange, first, orderedServer, paragraph } from "../../text/utils.js";
import { reloaded } from "../../utils.js";

describe("rows of letters of crdt()", () => {
  test("a text of the root is the node 0", () => {
    const [[insert]] = decode(["s.0", "@0,title|x"]);
    expect(insert).toStrictEqual([7, "s.0", "x", 0, [0, "title"], 0]);
  });

  // The setup made "s.-" (the paragraph) and "s.0" to "s.3" ("abcd").
  type Body = ReturnType<typeof first>["state"]["body"];
  test.each<[string, ((body: Body) => void)[], rows: string]>([
    ["after the last one", [(t) => t.insert(4, "x")], '".3|x"'],
    ["at the start of the text", [(t) => t.insert(0, "x")], '".0^x"'],
    ["between two", [(t) => t.insert(2, "x")], '".2^x"'],
    [
      "at the end of new ones",
      [(t) => t.insert(2, "x"), (t) => t.insert(3, "y")],
      '".2^x","-1|y"',
    ],
    [
      "at the start of new ones",
      [(t) => t.insert(2, "x"), (t) => t.insert(2, "y")],
      '".2^x","-1^y"',
    ],
    [
      "in new ones",
      [(t) => t.insert(2, "xz"), (t) => t.insert(3, "y")],
      '".2^xz","-1^y"',
    ],
    [
      "at the start of a text whose first one is deleted",
      [(t) => t.delete(0, 1), (t) => t.insert(0, "x")],
      '".0^x"',
    ],
    [
      "at the start of a text without its first one, which go with the next one",
      [(t) => t.moveTo(0, 1, t, 3), (t) => t.insert(0, "x")],
      '-2,".0",".3",".1",".1@.1|x"',
    ],
    [
      "with the marks of the format in them",
      [(t) => t.insert(2, "^|@"), (t) => t.insert(5, "|^@")],
      '".2^^|@","-1||^@"',
    ],
  ])("new ones %s", (_, edits, expected) => {
    const setup = (doc: Doc) => paragraph(doc, "abcd");
    const { server, replica, edit } = orderedServer(setup);
    const [doc, other] = [replica(), replica()];
    const batches = edits.flatMap((write) =>
      edit(doc, (doc) => write(first(doc).state.body)),
    );
    const session = server.root.first!.id.split(".")[0]!;
    const rows = JSON.stringify(
      batches.flatMap(([, ...rest]): unknown[] => rest),
    );
    expect(rows.replaceAll(`${session}.`, ".")).toBe(`[${expected}]`);
    exchange([other, batches]);
    expect(other.toJSON()).toStrictEqual(doc.toJSON());
    expect(reloaded(doc).toJSON()).toStrictEqual(doc.toJSON());
  });
});

test("a crdt() edit that only inserts letters has no turn", () => {
  const { replica } = orderedServer((doc) => paragraph(doc, "ab"));
  const doc = replica();
  const node = first(doc).id;
  const next = batch("q.3:9", `@${node},body|x`);
  expect(() => doc.applyOperations(next)).toThrow("is not the id of an edit");
});
