/**
 * Minimal JSON-RPC 2.0 peer over newline-delimited JSON on stdio, as used by
 * the Agent Client Protocol (ACP) v1. We play the *client* role: we spawn the
 * agent and talk to it over its stdin/stdout.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";

type JsonValue = unknown;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcRequestError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

type RequestHandler = (params: any) => Promise<JsonValue> | JsonValue;
type NotificationHandler = (params: any) => void;

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  method: string;
}

/** Max size of a single JSON-RPC line we will buffer from an agent (16 MiB). */
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private requestHandlers = new Map<string, RequestHandler>();
  private notificationHandlers = new Map<string, NotificationHandler>();
  private closed = false;
  private closeListeners: Array<(reason: string) => void> = [];
  private readonly write: (line: string) => void;
  private readonly log: (msg: string) => void;

  constructor(write: (line: string) => void, log: (msg: string) => void = () => {}) {
    this.write = write;
    this.log = log;
  }

  onRequest(method: string, handler: RequestHandler) {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler) {
    this.notificationHandlers.set(method, handler);
  }

  onClose(listener: (reason: string) => void) {
    this.closeListeners.push(listener);
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error("connection closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    if (this.closed) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** Feed one complete line received from the peer. */
  handleLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // Agents sometimes print non-protocol noise to stdout; ignore it.
      this.log(`ignoring non-JSON line from agent: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if ("method" in msg && typeof msg.method === "string") {
      if ("id" in msg && msg.id !== undefined && msg.id !== null) {
        void this.dispatchRequest(msg.id, msg.method, msg.params);
      } else {
        const handler = this.notificationHandlers.get(msg.method);
        if (handler) {
          try {
            handler(msg.params);
          } catch (e) {
            this.log(`notification handler ${msg.method} threw: ${String(e)}`);
          }
        }
      }
      return;
    }

    if ("id" in msg) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err: RpcError = msg.error;
        p.reject(new RpcRequestError(err.code, `${p.method}: ${err.message}`, err.data));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) p.reject(new Error(`connection closed: ${reason}`));
    this.pending.clear();
    for (const l of this.closeListeners) l(reason);
  }

  get isClosed() {
    return this.closed;
  }

  private async dispatchRequest(id: number | string, method: string, params: unknown) {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await handler(params);
      this.send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (e) {
      if (e instanceof RpcRequestError) {
        this.send({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message, data: e.data } });
      } else {
        this.send({ jsonrpc: "2.0", id, error: { code: -32603, message: String((e as Error)?.message ?? e) } });
      }
    }
  }

  private send(msg: unknown) {
    if (this.closed) return;
    this.write(JSON.stringify(msg) + "\n");
  }
}

/** Wire a JsonRpcPeer to a spawned subprocess's stdio. */
export function attachToProcess(proc: ChildProcessWithoutNullStreams, log: (msg: string) => void): JsonRpcPeer {
  const peer = new JsonRpcPeer((line) => {
    if (proc.stdin.writable) proc.stdin.write(line);
  }, log);
  // Writing to an agent that already exited raises EPIPE on stdin; the exit handler reports it.
  proc.stdin.on("error", () => {});

  let stderrTail = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (text: string) => {
    const t = text.trimEnd();
    if (!t) return;
    stderrTail = (stderrTail + "\n" + t).slice(-4000);
    log(`[agent stderr] ${t.slice(0, 2000)}`);
  });

  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      peer.handleLine(line);
    }
    if (buf.length > MAX_LINE_BYTES) {
      log("agent emitted an oversized line; dropping buffer");
      buf = "";
    }
  });

  const tail = () => stderrTail.trim().split("\n").slice(-3).join(" ").slice(-400);
  // e.g. ENOENT when the configured command doesn't exist.
  proc.on("error", (e) => peer.close(`agent failed to start: ${e.message}`));
  proc.on("close", (code, signal) => {
    if (buf.trim()) peer.handleLine(buf);
    const how = signal ? `signal ${signal}` : `code ${code}`;
    peer.close(`agent exited with ${how}${tail() ? `: ${tail()}` : ""}`);
  });
  return peer;
}
