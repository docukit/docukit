/**
 * DocSync's version. Bump it on any breaking change to DocNode's stored format,
 * DocSync's protocol or the IndexedDB stores. It names the IndexedDB database and the
 * BroadcastChannel, and the server rejects clients that send another one, so
 * data of two versions never mixes. For migration policies, see
 * https://github.com/docukit/docukit/pull/81
 */
export const VERSION = 3;

/** The server's rejection message for a client of another version. */
export const VERSION_MISMATCH = "Version mismatch";
