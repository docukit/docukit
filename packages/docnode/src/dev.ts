/**
 * Whether errors have their messages: not in production, nor where there is no
 * `process.env` (a browser without a bundler), as reading it throws there. Only
 * the published files read this (see `scripts/docnode-error-codes.ts`).
 *
 * They also have `process.env.NODE_ENV !== "production"` where each message is:
 * that is what bundlers replace, and so they leave the messages out. It is not
 * enough to look for `process` there: a bundler replaces the whole expression,
 * and a browser still has no `process`, in development too.
 */
export let isDev = false;
try {
  isDev = process.env.NODE_ENV !== "production";
} catch {
  // No `process.env`.
}
