import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { Egress, EgressRequest, EgressResponse } from "../ports/egress";

/** The Egress port, plus the listener lifecycle of the reverse proxy. */
export interface EgressProxy extends Egress {
  /** Binds the listener and returns the bound port. `0` picks an ephemeral port. */
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST"]);
const API_PREFIX = "/api/";
const MODEL_PATH = /^\/api\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const MANAGEMENT: ReadonlySet<string> = new Set(["pull", "push", "create", "delete", "copy"]);

/**
 * Pure rule for one request. `rawTarget` is the target as received: a path, and an
 * optional query after the first `?`. Only the path is checked; the query is passed on.
 */
export function isAllowed(method: string, rawTarget: string): boolean {
  if (!METHODS.has(method)) return false;
  const q = rawTarget.indexOf("?");
  const path = q === -1 ? rawTarget : rawTarget.slice(0, q);
  if (!MODEL_PATH.test(path)) return false;
  const segments = path.slice(API_PREFIX.length).split("/");
  if (segments.some((s) => s === "." || s === "..")) return false;
  return !MANAGEMENT.has(segments[0] ?? "");
}

/** The upstream is fixed at start-up. The request never chooses it. */
function parseUpstream(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("egress upstream must be an absolute http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("egress upstream must use the http or https scheme");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("egress upstream must not carry user info");
  }
  return url;
}

const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "authorization",
  "cookie",
  "forwarded",
]);
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);

function isDroppedRequestHeader(name: string): boolean {
  return (
    DROPPED_REQUEST_HEADERS.has(name) || name.startsWith("proxy-") || name.startsWith("x-forwarded-")
  );
}

/** Every runner header except the ones that carry identity or route. No key is added. */
function forwardedRequestHeaders(h: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(h)) {
    if (value === undefined || isDroppedRequestHeader(name)) continue;
    out[name] = value;
  }
  return out;
}

function forwardedResponseHeaders(h: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(h)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue;
    out[name] = value;
  }
  return out;
}

const FORBIDDEN_TEXT = "forbidden\n";
const BAD_GATEWAY_TEXT = "bad gateway\n";

function reply(res: ServerResponse, status: 403 | 502, text: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function forward(upstream: URL, req: IncomingMessage, res: ServerResponse): void {
  const method = req.method ?? "";
  const target = req.url ?? "";
  if (!isAllowed(method, target)) {
    // Nothing reaches the upstream. Drain the body so that the connection can be reused.
    req.resume();
    reply(res, 403, FORBIDDEN_TEXT);
    return;
  }

  const options = {
    hostname: upstream.hostname.replace(/^\[(.*)\]$/, "$1"),
    port: upstream.port === "" ? undefined : Number(upstream.port),
    method,
    path: target,
    headers: forwardedRequestHeaders(req.headers),
  };
  const out: ClientRequest =
    upstream.protocol === "https:" ? httpsRequest(options) : httpRequest(options);

  out.on("response", (up: IncomingMessage) => {
    res.writeHead(up.statusCode ?? 502, forwardedResponseHeaders(up.headers));
    // Streamed, not buffered: each chunk goes to the runner as it arrives.
    up.on("error", () => res.destroy());
    up.once("close", () => {
      if (!up.complete) res.destroy();
    });
    up.pipe(res);
  });

  out.on("error", () => {
    // A late error after the reply is ignored. Before headers, it is a 502.
    if (res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else reply(res, 502, BAD_GATEWAY_TEXT);
  });

  // A client that goes away aborts the upstream request.
  req.on("error", () => out.destroy());
  res.on("close", () => {
    if (!res.writableFinished) out.destroy();
  });

  req.pipe(out);
}

export function createEgressProxy(opts: { upstream: string }): EgressProxy {
  const upstream = parseUpstream(opts.upstream);
  const server: Server = createServer((req, res) => forward(upstream, req, res));

  return {
    async handle(r: EgressRequest): Promise<EgressResponse> {
      return { status: isAllowed(r.method, r.path) ? 200 : 403 };
    },

    listen(port = 0, host = "127.0.0.1"): Promise<number> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },

    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
