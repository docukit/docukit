/**
 * DocSync's version. Bump it on any breaking change to DocNode's stored format,
 * DocSync's protocol or the IndexedDB stores. It names the
 * BroadcastChannel, and the server rejects clients that send another one, so
 * data of two versions never mixes. For migration policies, see
 * https://github.com/docukit/docukit/pull/81
 */
export const VERSION = 5;

// The wire changed in v5 but snapshots and pending operations are still v4.
// Upgrade this database in place instead of abandoning unsent work.
export const STORAGE_VERSION = 4;

/** The server's rejection message for a client of another version. */
export const VERSION_MISMATCH = "Version mismatch";
