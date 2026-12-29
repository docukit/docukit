// What the measured processes (child.ts, warm-pilot.ts) use of the upstream harness and of a library's factory:
// plain JS modules, loaded by path. Guards check them once, at load, outside every window; the factory used in the
// timing pass is the library's own object, not wrapped. No dependencies, so loading it changes nothing measured.
import { pathToFileURL } from "node:url";

export type Factory = {
  create(handler: (update: unknown) => void): unknown;
  load(handler: (update: unknown) => void, bin: unknown): unknown;
  getName(): unknown;
};
type Harness = {
  runBenchmarks(factory: Factory, filter: (name: string) => boolean): unknown;
  resetResults(): unknown;
  setRepeat?: (on: boolean) => unknown;
  finishGc?: () => unknown;
  benchmarkResults: Record<string, unknown>;
};
export const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null;
const isClass = (x: unknown): x is new () => unknown => typeof x === "function";
const isFactory = (x: unknown): x is Factory =>
  isRecord(x) &&
  typeof x.create === "function" &&
  typeof x.load === "function" &&
  typeof x.getName === "function";
const isHarness = (x: unknown): x is Harness =>
  isRecord(x) &&
  typeof x.runBenchmarks === "function" &&
  typeof x.resetResults === "function" &&
  (x.setRepeat === undefined || typeof x.setRepeat === "function") &&
  (x.finishGc === undefined || typeof x.finishGc === "function") &&
  isRecord(x.benchmarkResults);

/** A new factory of the class `name` of the module at `path`. */
export const newFactory = async (path: string, name: string) => {
  const module: unknown = await import(pathToFileURL(path).href);
  const Factory = isRecord(module) ? module[name] : undefined;
  if (!isClass(Factory)) throw new Error(`${path} has no ${name}`);
  const factory = new Factory();
  if (!isFactory(factory)) throw new Error(`${path}: ${name} is not a factory`);
  return factory;
};

/** The harness module at `path` (cb/js-lib-fair/index.js). */
export const harness = async (path: string) => {
  const lib: unknown = await import(pathToFileURL(path).href);
  if (!isHarness(lib))
    throw new Error(`${path}: not the crdt-benchmarks harness`);
  return lib;
};
