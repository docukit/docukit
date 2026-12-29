import type { Presence } from "../../shared/types.js";
import type {
  AuthenticatedSocketData,
  ServerConnectionSocket,
  ServerSocket,
} from "../types.js";

export function localPresenceRoom({
  userId,
  deviceId,
}: Pick<AuthenticatedSocketData, "userId" | "deviceId">) {
  return `local-presence:${JSON.stringify([userId, deviceId])}`;
}

export function presenceOnJoin<TContext, S extends object, O extends object>(
  io: ServerSocket<TContext, S, O>,
  socket: ServerConnectionSocket<TContext, S, O>,
  presence: Presence | undefined,
) {
  if (!presence || !socket.data.supportsLocalPresence) return presence;
  const localSocketIds = io.sockets.adapter.rooms.get(
    localPresenceRoom(socket.data),
  );
  if (!localSocketIds) return presence;

  // Local tabs answer the new tab on BroadcastChannel with their current state.
  const remotePresence = { ...presence };
  for (const socketId of localSocketIds) {
    const peer = io.sockets.sockets.get(socketId);
    if (peer) delete remotePresence[peer.data.clientId];
  }
  return Object.keys(remotePresence).length > 0 ? remotePresence : undefined;
}

/**
 * Updates server presence state for a document and broadcasts the change
 * to other clients in the doc room. Handlers import and call this directly.
 */
export function applyPresenceUpdate<
  TContext,
  S extends object,
  O extends object,
>(
  presenceByDoc: Map<string, Presence>,
  socket: ServerConnectionSocket<TContext, S, O>,
  clientId: string,
  args: { docId: string; presence: unknown; localTabsNotified?: boolean },
): void {
  const { docId, presence, localTabsNotified } = args;
  const currentPresence = presenceByDoc.get(docId) ?? {};

  if (presence === null || presence === undefined) {
    delete currentPresence[clientId];
    if (Object.keys(currentPresence).length > 0) {
      presenceByDoc.set(docId, currentPresence);
    } else {
      presenceByDoc.delete(docId);
    }
  } else {
    const newPresence = { ...currentPresence, [clientId]: presence };
    presenceByDoc.set(docId, newPresence);
  }

  const room = socket.to(`doc:${docId}`);
  const recipients =
    localTabsNotified && socket.data.supportsLocalPresence
      ? room.except(localPresenceRoom(socket.data))
      : room;
  recipients.emit("presence", {
    docId,
    presence: { [clientId]: presence ?? null },
  });
}
