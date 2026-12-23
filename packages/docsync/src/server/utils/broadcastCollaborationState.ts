import type { DocSyncServer } from "../index.js";

export function broadcastCollaborationState<
  TContext,
  D extends object,
  S extends object,
  O extends object,
>(server: DocSyncServer<TContext, D, S, O>, docId: string): void {
  const io = server["_io"];
  const room = io.sockets.adapter.rooms.get(`doc:${docId}`);
  if (!room) return;

  const socketIds: string[] = [];
  const userIds = new Set<string>();
  const deviceIds = new Set<string>();
  for (const socketId of room) {
    if (!server["_socketToDocsMap"].get(socketId)?.has(docId)) continue;
    const targetSocket = io.sockets.sockets.get(socketId);
    if (!targetSocket) continue;
    const { userId, deviceId } = targetSocket.data;
    socketIds.push(socketId);
    userIds.add(userId);
    deviceIds.add(deviceId);
  }

  // Only tabs of the same account on one device can rely on BroadcastChannel.
  const hasCollaborators = userIds.size > 1 || deviceIds.size > 1;
  for (const socketId of socketIds) {
    const targetSocket = io.sockets.sockets.get(socketId);
    if (!targetSocket) continue;
    targetSocket.emit("collaboration", { docId, hasCollaborators });
  }
}
