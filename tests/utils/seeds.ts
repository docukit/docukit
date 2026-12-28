/**
 * How many seeds a random test runs. CI runs the test's default number; the
 * `SEEDS` environment variable runs another number on demand:
 *
 * ```sh
 * SEEDS=5000 pnpm vitest --project "node*" tests/docnode/text/randomMoves.test.ts
 * ```
 *
 * What one seed is depends on the test: its comment says.
 */
const asked = process.env.SEEDS;
const count = asked === undefined || asked === "" ? undefined : Number(asked);
if (count !== undefined && !(Number.isInteger(count) && count > 0))
  throw new Error(`SEEDS must be a whole number above 0, not "${asked}"`);

/** `SEEDS` when it is set, else `ci`. */
export const seedCount = (ci: number) => count ?? ci;

/**
 * The timeout of a test that runs many seeds: `ci` ms with the default
 * number, and none with `SEEDS`, since a big run can take minutes.
 */
export const seedTimeout = (ci: number) => (count === undefined ? ci : 0);
