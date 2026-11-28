/**
 * Runs fetch-style handlers (Request → Response) on node:http / node:https.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { TLSSocket } from "node:tls";

export interface RequestContext {
  /** SHA-256 (hex) of the verified client certificate, on mTLS connections. */
  clientCertFingerprint?: string;
}

export type FetchHandler = (req: Request, ctx: RequestContext) => Promise<Response>;

/** Hard cap on request bodies, enforced while reading (handlers apply tighter limits). */
const MAX_BODY_BYTES = 1024 * 1024;

export function clientCertFingerprint(socket: unknown): string | undefined {
  if (!(socket instanceof TLSSocket) || !socket.authorized) return undefined;
  const raw = socket.getPeerCertificate()?.raw;
  return raw ? createHash("sha256").update(raw).digest("hex") : undefined;
}

export function nodeListener(handler: FetchHandler, log: (m: string) => void = () => {}) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (c: Buffer) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "request body too large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", async () => {
      if (aborted) return;
      try {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
          else if (v !== undefined) headers.set(k, v);
        }
        const method = req.method ?? "GET";
        const request = new Request(`http://localhost${req.url ?? "/"}`, {
          method,
          headers,
          body: method === "GET" || method === "HEAD" || !chunks.length ? undefined : Buffer.concat(chunks),
        });
        const response = await handler(request, { clientCertFingerprint: clientCertFingerprint(req.socket) });
        const body = Buffer.from(await response.arrayBuffer());
        if (res.destroyed) return;
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(body);
      } catch (e) {
        log(`request handling failed: ${String((e as Error)?.stack ?? e)}`);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      }
    });
  };
}
