import {
  Doc,
  ordered as orderedMode,
  type DocConfig,
  type Json,
  type JsonDoc,
  type StateDefinition,
} from "@docukit/docnode";
import { _INTERNAL_isText as isText } from "@docukit/docnode/internal";
import {
  own,
  upgradeOperations,
  type LegacyOperations,
} from "./legacyOperations.js";

/**
 * A document in the legacy format: each node is `[id, type, state,
 * children?]`, with each state value as a string of JSON. It takes the
 * `JsonDoc` type of `@docukit/docnode` 0.4.
 */
export type LegacyJsonDoc = [
  id: string,
  type: string,
  state: Record<string, string>,
  children?: LegacyJsonDoc[] | undefined,
];

/**
 * Converts a document in the legacy format (`LegacyJsonDoc`) so that
 * `Doc.fromJSON` can load it. Each node keeps its id. The new format does
 * not have the document id: it is the first item of the legacy document.
 *
 * `config` is the app's config: each state value is read with the
 * `fromJSON` of its definition, as `Doc.fromJSON` reads it. The legacy
 * format had no `text()`, so a key that `config` declares with `text()`
 * throws: convert it with `string()`, then change it in the app. The `register`
 * of each extension does not run: the document is the legacy one, without
 * the nodes or changes that the app's extensions make when it loads.
 * Its `mode` is not used: the result is a document of `ordered()`, the
 * only mode older versions had.
 *
 * @throws if the document has a node type or a state key that `config`
 * does not define, a value that its definition does not read, or a key
 * that `config` declares with `text()`.
 *
 * @example
 * ```ts
 * const json = fromLegacyJson(config, stored);
 * const doc = Doc.fromJSON({ ...config, id: stored[0] }, json);
 * ```
 */
export function fromLegacyJson(
  config: Omit<DocConfig, "mode">,
  legacy: LegacyJsonDoc,
): JsonDoc {
  const [id, type] = legacy;
  if (type !== config.type)
    throw new Error(
      `The legacy document is of type '${type}', but the config's type is '${config.type}'.`,
    );
  const types = typesOf(config);
  // A document checks the ids it receives only with a generator with
  // `allNodes`, as `Doc.fromJSON` does.
  const generator = config.nodeIdGenerator;
  const checksIds = generator?.allNodes === true;
  const ids = new Set<string>();
  // The document as the legacy operations that insert it: an insert of the
  // children of each node, and the state of each one in the patch.
  const ordered: LegacyOperations[0][number][] = [];
  const patch: LegacyOperations[1] = {};
  const walk = (node: LegacyJsonDoc, isRoot: boolean) => {
    const [nodeId, nodeType, state, children] = node;
    if (ids.has(own(nodeId, "node id")))
      throw new Error(`The node id '${nodeId}' is twice in the document.`);
    ids.add(nodeId);
    if (!isRoot && checksIds && !generator.validate(nodeId))
      throw new Error(`Invalid node id: ${nodeId}.`);
    const definition = types.get(nodeType);
    if (!definition)
      throw new Error(
        `The node '${nodeId}' is of type '${nodeType}', which the config does not define.`,
      );
    for (const key in state) {
      const stateDefinition =
        definition.states.get(key) ?? definition.additional;
      if (!stateDefinition)
        throw new Error(
          `The node '${nodeId}' of type '${nodeType}' has the state key '${key}', which the config does not define.`,
        );
      if (isText(stateDefinition))
        throw new Error(
          `The state key '${key}' of the node type '${nodeType}' is a text(), but the legacy format had no text(): convert it with string(), then change it in the app.`,
        );
    }
    if (Object.keys(state).length > 0) patch[nodeId] = state;
    if (!children?.length) return;
    ordered.push([
      0,
      children.map(([childId, childType]) => [childId, childType]),
      isRoot ? 0 : nodeId,
      0,
      0,
    ]);
    for (const child of children) walk(child, false);
  };
  walk(legacy, true);
  // Without the `register` of each extension: it could add nodes to the
  // converted document, as it does to a new one. Its operations are of the
  // ordered mode, the only one older versions had.
  const doc = new Doc({
    ...config,
    id,
    mode: orderedMode(),
    extensions: config.extensions.map(({ nodes = [] }) => ({ nodes })),
  });
  if (ordered.length === 0 && !patch[id]) return doc.toJSON();
  doc.applyOperations(upgradeOperations([ordered, patch]));
  doc.forceCommit();
  // A batch that throws is not applied, and its error is not thrown. So
  // each value is checked.
  for (const nodeId in patch) {
    const node = doc.getNodeById(nodeId);
    if (!node)
      throw new Error(
        "The legacy document could not be loaded with this config: the fromJSON of one of its states may have thrown.",
      );
    const definition = types.get(node.type)!;
    const state: Record<string, Json | undefined> = node.toJSON()[2];
    for (const key in patch[nodeId]) {
      const stateDefinition =
        definition.states.get(key) ?? definition.additional!;
      const value = jsonOf(stateDefinition, parseJson(patch[nodeId][key]!));
      const stored =
        key in state
          ? JSON.stringify(state[key])
          : jsonOf(stateDefinition, undefined);
      if (stored !== value)
        throw new Error(
          `The value of the state key '${key}' of the node '${nodeId}' is not the one its definition reads.`,
        );
    }
  }
  return doc.toJSON();
}

/** The JSON of `json` as `definition` reads it, as a string. */
function jsonOf(definition: StateDefinition, json: unknown) {
  const value = definition.fromJSON(json);
  return JSON.stringify(definition.toJSON ? definition.toJSON(value) : value);
}

/** Whether `value` is a state definition: it has a `fromJSON`. */
const isStateDefinition = (value: unknown): value is StateDefinition =>
  typeof value === "object" &&
  value !== null &&
  "fromJSON" in value &&
  typeof value.fromJSON === "function";

/** Whether the value of a `[key, value]` of a node's `state` is a definition. */
const isStateEntry = (
  entry: [string, unknown],
): entry is [string, StateDefinition] => isStateDefinition(entry[1]);

const parseJson: (text: string) => unknown = JSON.parse;

/**
 * The state definitions of each node type of `config` by key, and its
 * `additionalState`, which takes any other key.
 */
function typesOf(config: Omit<DocConfig, "mode">) {
  type Type = {
    states: Map<string, StateDefinition>;
    additional: StateDefinition | undefined;
  };
  const types = new Map<string, Type>([
    [config.type, { states: new Map(), additional: undefined }],
  ]);
  for (const extension of config.extensions)
    for (const definition of extension.nodes ?? []) {
      let type = types.get(definition.type);
      if (!type)
        types.set(
          definition.type,
          (type = { states: new Map(), additional: undefined }),
        );
      for (const [key, state] of Object.entries(definition.state).filter(
        isStateEntry,
      ))
        type.states.set(key, state);
      if (
        "additionalState" in definition &&
        isStateDefinition(definition.additionalState)
      )
        type.additional = definition.additionalState;
    }
  return types;
}
