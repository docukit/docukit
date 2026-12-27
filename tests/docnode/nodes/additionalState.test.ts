import { describe, expect, expectTypeOf, test } from "vitest";
import {
  Doc,
  defineNode,
  defineState,
  number,
  string,
  text,
  type DocConfig,
  type DocNode,
} from "@docukit/docnode";
import {
  applyInServerOrder,
  batchesOf,
  checkUndoManager,
  emptyUpdate,
  readable,
  replicaAfter,
} from "../utils.js";
import { testMode } from "../../utils/mode.js";

const Shape = defineNode({
  type: "shape",
  state: { name: string("") },
  additionalState: number(0),
});

const Plain = defineNode({ type: "plain", state: { name: string("") } });

/** Its default is "unset": `null` is a value of its own. */
const Labeled = defineNode({
  type: "labeled",
  additionalState: defineState({
    fromJSON: (json) =>
      typeof json === "string" || json === null ? json : "unset",
  }),
});

const upper = (text: string) => text.toUpperCase();

/** Its values are functions, stored by name. */
const Formatter = defineNode({
  type: "formatter",
  additionalState: defineState({
    fromJSON: (json) => (json === "upper" ? upper : (text: string) => text),
    toJSON: (format) => (format === upper ? "upper" : "none"),
  }),
});

const config = {
  id: "01kc52hq2wb2tqdx9yeh0r5k4t",
  type: "root",
  mode: testMode(),
  extensions: [{ nodes: [Shape, Plain, Labeled, Formatter] }],
} satisfies DocConfig;

/** A document with one shape, saved. */
function savedShape() {
  const doc = new Doc(config);
  doc.root.append(doc.createNode(Shape));
  doc.forceCommit();
  return doc.toJSON();
}

const shapeOf = (doc: Doc) => {
  const node = doc.root.first;
  if (!node?.is(Shape)) throw new Error("Expected a shape");
  return node;
};

/** A document with one node of `type`, after `change`, saved. */
function savedWith<T extends typeof Labeled | typeof Formatter>(
  type: T,
  change: (node: DocNode<T>) => void,
) {
  const doc = new Doc(config);
  const node = doc.createNode(type);
  doc.root.append(node);
  change(node);
  doc.forceCommit();
  return doc.toJSON();
}

const firstOf = <T extends typeof Labeled | typeof Formatter>(
  doc: Doc,
  type: T,
) => {
  const node = doc.root.first;
  if (!node?.is(type)) throw new Error(`Expected a ${type.type}`);
  return node;
};

describe("additionalState", () => {
  test("reaches any name with the definition of the type", () => {
    const doc = new Doc(config);
    checkUndoManager(2, doc, () => {
      const shape = doc.createNode(Shape);
      doc.root.append(shape);
      const props = shape.additionalState;
      expectTypeOf(props.get("width")).toEqualTypeOf<number>();
      expectTypeOf(shape.state.name.get()).toEqualTypeOf<string>();
      expect(props.get("width")).toBe(0);
      expect(props.keys()).toStrictEqual([]);
      props.set("width", 10);
      props.set("height", 5);
      doc.forceCommit();
      expect(props.get("width")).toBe(10);
      expect(props.keys()).toStrictEqual(["width", "height"]);
      // The default is no value.
      props.set("height", 0);
      expect(props.keys()).toStrictEqual(["width"]);
    });
  });

  test("a type without it cannot use it", () => {
    const plain = new Doc(config).createNode(Plain);
    expectTypeOf<typeof plain.additionalState>().toBeNever();
    expect(() => plain.additionalState).toThrowError(
      "Node type 'plain' has no additionalState.",
    );
  });

  test("two people who set two names both keep theirs", () => {
    const { server, replicas } = applyInServerOrder(
      config,
      savedShape(),
      (doc) => shapeOf(doc).additionalState.set("width", 10),
      (doc) => shapeOf(doc).additionalState.set("height", 5),
    );
    for (const doc of [server, ...replicas]) {
      expect(shapeOf(doc).additionalState.get("width")).toBe(10);
      expect(shapeOf(doc).additionalState.get("height")).toBe(5);
    }
  });

  test("setting the default over a stored null reaches the other replicas", () => {
    const initial = savedWith(Labeled, (node) =>
      node.additionalState.set("label", null),
    );
    const { server, replicas } = applyInServerOrder(
      config,
      initial,
      (doc) => firstOf(doc, Labeled).additionalState.set("label", "unset"),
      () => undefined,
    );
    for (const doc of [server, ...replicas])
      expect(firstOf(doc, Labeled).additionalState.get("label")).toBe("unset");
  });

  test("setting the value a name has, or the default of a missing one, writes nothing", () => {
    const doc = Doc.fromJSON(config, savedShape());
    const props = shapeOf(doc).additionalState;
    props.set("width", 10);
    emptyUpdate(doc, () => {
      props.set("width", 10);
      props.set("height", 0);
    });
  });

  test("a function is set as a value, not called as an updater", () => {
    const { server, replicas } = applyInServerOrder(
      config,
      savedWith(Formatter, () => undefined),
      (doc) => firstOf(doc, Formatter).additionalState.set("title", upper),
      () => undefined,
    );
    for (const doc of [server, ...replicas])
      expect(firstOf(doc, Formatter).additionalState.get("title")).toBe(upper);
  });

  test("a stored document writes each name once, with the keys of its type", () => {
    const doc = new Doc(config);
    const shapes = [doc.createNode(Shape), doc.createNode(Shape)];
    doc.root.append(...shapes);
    shapes[0]!.additionalState.set("width", 10);
    shapes[1]!.additionalState.set("width", 20);
    shapes[1]!.state.name.set("box");
    doc.forceCommit();
    const json = doc.toJSON();
    expect(readable(json)[2]).toStrictEqual([["shape", "name", "width"]]);
    const loaded = Doc.fromJSON(config, json);
    loaded.forceCommit();
    expect(shapeOf(loaded).additionalState.get("width")).toBe(10);
    expect(loaded.toJSON()).toStrictEqual(json);
    // A name no node has any more is left out of the next load's types.
    for (const shape of shapes) shape.additionalState.set("width", 0);
    doc.forceCommit();
    const reloaded = Doc.fromJSON(config, doc.toJSON());
    reloaded.forceCommit();
    const cleared = reloaded.toJSON();
    expect(readable(cleared)[2]).toStrictEqual([["shape", "name"]]);
  });

  test("replicas with the same nodes store the same names, whatever their order", () => {
    const initial = savedShape();
    const [width, depth, noDepth, height] = batchesOf(
      config,
      initial,
      (doc) => shapeOf(doc).additionalState.set("width", 10),
      (doc) => shapeOf(doc).additionalState.set("depth", 3),
      // No node stores "depth" any more.
      (doc) => shapeOf(doc).additionalState.set("depth", 0),
      (doc) => shapeOf(doc).additionalState.set("height", 5),
    );
    const first = replicaAfter(config, initial, [
      width!,
      depth!,
      noDepth!,
      height!,
    ]);
    const second = replicaAfter(config, initial, [
      height!,
      depth!,
      noDepth!,
      width!,
    ]);
    const json = first.toJSON();
    expect(second.toJSON()).toStrictEqual(json);
    expect(readable(json)[2]).toStrictEqual([
      ["shape", "name", "height", "width"],
    ]);
  });

  test("a name is not a declared key, nor a key every object has", () => {
    const props = new Doc(config).createNode(Shape).additionalState;
    expect(() => props.set("name", 1)).toThrowError(
      "'name' is a declared key of node type 'shape': it is not additional state.",
    );
    expect(() => props.get("toString")).toThrowError(
      "Invalid state key: 'toString' is a key that every object has.",
    );
  });

  test("a stored document cannot give a name that every object has", () => {
    const doc = Doc.fromJSON(config, savedShape());
    shapeOf(doc).additionalState.set("width", 10);
    doc.forceCommit();
    const json = doc.toJSON();
    if (json.length === 2) throw new Error("Expected the long form");
    expect(json[2]).toStrictEqual([["shape", "name", "width"]]);
    json[2] = [["shape", "name", "__proto__"]];
    expect(() => Doc.fromJSON(config, json)).toThrowError(
      "Invalid state key: '__proto__' is a key that every object has.",
    );
  });

  test("a type has at most one, and it is not a text", () => {
    const Other = defineNode({ type: "shape", additionalState: number(0) });
    expect(
      () =>
        new Doc({
          type: "root",
          mode: testMode(),
          extensions: [{ nodes: [Shape, Other] }],
        }),
    ).toThrowError("Node type 'shape' has two definitions of additionalState.");
    const Texts = defineNode({ type: "texts", additionalState: text() });
    expect(
      () =>
        new Doc({
          type: "root",
          mode: testMode(),
          extensions: [{ nodes: [Texts] }],
        }),
    ).toThrowError(
      "The additionalState of node type 'texts' cannot be a text().",
    );
  });
});
