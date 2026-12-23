import type { ClientToServerEvents } from "../../shared/types.js";
import type { ClientSocket } from "../types.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

type ResponseOf<E extends keyof ClientToServerEvents> = Parameters<
  Parameters<ClientToServerEvents[E]>[1]
>[0];

/**
 * Send a request to the server for a DocSync event and return the response.
 * Applies a timeout to avoid hanging if the socket disconnects during the request.
 */
export function request<E extends keyof ClientToServerEvents>(
  socket: ClientSocket,
  event: E,
  payload: Parameters<ClientToServerEvents[E]>[0],
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<ResponseOf<E>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Request timeout: ${String(event)}`)),
      timeoutMs,
    );
    (socket.emit as (ev: E, p: unknown, cb: (res: unknown) => void) => void)(
      event,
      payload,
      (response) => {
        clearTimeout(timeout);
        resolve(response as ResponseOf<E>);
      },
    );
  });
}
