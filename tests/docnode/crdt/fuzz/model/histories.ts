import type { History } from "./engine.js";
import {
  type Desc,
  type Op,
  type Shape,
  Replica,
  descs,
  resolve,
  shapes,
} from "./model.js";

/** The document every history starts from. */
export const BASE = ["ab", "c"];

/** What `peer` sees: the base and the edits `sees` of `ops`. */
function replicaOf(peer: number, baseOp: Op, ops: Op[], sees: number[]) {
  const r = new Replica(peer);
  r.receive(baseOp);
  for (const j of sees) r.receive(ops[j]!);
  return r;
}

/**
 * Every history of `n` edits by up to 3 people: every "who saw what", and
 * every edit the author can make on what they see.
 */
export function* everyHistory(n: number): Generator<History> {
  const baseOp = new Replica(0).start(BASE);
  function* visit(shape: Shape, chosen: Desc[], ops: Op[]): Generator<History> {
    const step = chosen.length;
    if (step === shape.length) {
      yield { base: BASE, shape, descs: chosen };
      return;
    }
    const { peer, sees } = shape[step]!;
    const make = () => replicaOf(peer, baseOp, ops, sees);
    for (const d of descs(make(), step)) {
      const op = resolve(make(), d);
      if (op) yield* visit(shape, [...chosen, d], [...ops, op]);
    }
  }
  for (const shape of shapes(n)) yield* visit(shape, [], []);
}

/** Random numbers below `n`, the same ones for a seed. */
function randomOf(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % n;
  };
}

const shapesOf3 = [...shapes(3)];

/** A random history of 3 edits: the same one for a seed. */
export function randomHistory(seed: number): History {
  const random = randomOf(seed);
  const baseOp = new Replica(0).start(BASE);
  const shape = shapesOf3[random(shapesOf3.length)]!;
  const chosen: Desc[] = [];
  const ops: Op[] = [];
  shape.forEach(({ peer, sees }, step) => {
    const all = descs(replicaOf(peer, baseOp, ops, sees), step);
    for (;;) {
      const d = all[random(all.length)]!;
      const op = resolve(replicaOf(peer, baseOp, ops, sees), d);
      if (!op) continue;
      chosen.push(d);
      ops.push(op);
      return;
    }
  });
  return { base: BASE, shape, descs: chosen };
}
