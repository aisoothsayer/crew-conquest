import { EventEmitter } from "node:events";

// GameServer was written for the "ws" package. This is the small part of a
// "ws" socket it uses, on top of a Cloudflare WebSocket, so the game rules in
// game/src/server run here unchanged.
export default class GameSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly OPEN = 1;
  private closed = false;

  constructor(private readonly raw: WebSocket) {
    super();
    raw.addEventListener("message", (event) => {
      const data = event.data;
      this.emit(
        "message",
        typeof data === "string"
          ? Buffer.from(data)
          : Buffer.from(data as ArrayBuffer),
      );
    });
    raw.addEventListener("close", (event) => {
      try {
        raw.close(event.code === 1005 ? 1000 : event.code, event.reason);
      } catch {
        // Already closed from this side.
      }
      this.finish();
    });
    raw.addEventListener("error", () => this.finish());
  }

  get readyState(): number {
    return this.closed ? GameSocket.CLOSED : this.raw.readyState;
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState !== GameSocket.OPEN) return;
    try {
      this.raw.send(data as ArrayBuffer);
    } catch {
      this.finish();
    }
  }

  close(code = 1000, reason = ""): void {
    try {
      this.raw.close(code, reason);
    } catch {
      // Already closed.
    }
    // "ws" reports a close it started once the handshake ends. The other side
    // may be gone, so report it here instead of waiting for an answer.
    queueMicrotask(() => this.finish());
  }

  terminate(): void {
    this.close();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}
export { GameSocket as WebSocket };
