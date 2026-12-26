// The private page: the queue for the owner, and the stop switch. It serves HTTP behind
// `tailscale serve`, which sets the identity header. It holds no GitHub credential.
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import type { Agent, Page, PageRequest, PageResponse, WorkItem } from "../ports";

/** The default port of the HTTP listener. `tailscale serve` forwards to it. */
export const PAGE_PORT = 8088;

/** Set by `tailscale serve` to the login of the tailnet user. Only exactly one value counts. */
const IDENTITY_HEADER = "tailscale-user-login";

const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";

/** No script, no style, no frame, and no form to another origin. */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
  "cache-control": "no-store",
};

export interface PageOptions {
  ownerLogin: string;
  /** The items in queue order. Read on every request. */
  items: () => Promise<WorkItem[]>;
  stopFile: string;
  agent: Pick<Agent, "killAll">;
}

/** The Page port, plus the HTTP listener lifecycle. */
export interface PageServer extends Page {
  /** Binds the listener and returns the bound port. `0` picks an ephemeral port. */
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text from outside (issues, agents) so that it shows as plain text. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** Titles are untrusted. Newlines are folded so that one item is one line. */
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");

function layout(title: string, main: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${title}</title>`,
    "</head>",
    "<body>",
    main,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function renderItem(it: WorkItem): string {
  const pin = it.pinned ? " <span>pinned</span>" : "";
  return (
    `<li><code>${escapeHtml(it.id)}</code> <span>${escapeHtml(it.state)}</span>${pin} ` +
    `${escapeHtml(oneLine(it.title))}</li>`
  );
}

function queuePage(items: readonly WorkItem[]): string {
  const list =
    items.length === 0 ? "<p>queue is empty</p>" : `<ol>\n${items.map(renderItem).join("\n")}\n</ol>`;
  const controls = [
    '<form method="post" action="/stop"><button type="submit">Stop all work</button></form>',
    '<form method="post" action="/resume"><button type="submit">Allow runs again</button></form>',
  ].join("\n");
  return layout("factory queue", `<h1>Queue</h1>\n${list}\n${controls}`);
}

function noticePage(text: string): string {
  return layout("factory", `<p>${escapeHtml(text)}</p>\n<p><a href="/">queue</a></p>`);
}

/** The login from the identity header. A repeated header is not the owner, so it gives undefined. */
function identityOf(req: IncomingMessage): string | undefined {
  const raw = req.rawHeaders;
  let login: string | undefined;
  let count = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if ((raw[i] ?? "").toLowerCase() === IDENTITY_HEADER) {
      count++;
      login = raw[i + 1];
    }
  }
  return count === 1 ? login : undefined;
}

/**
 * Browsers send Sec-Fetch-Site on each request. A state change that comes from another site
 * (a page the owner visits) is refused. A request with no such header is not a browser's
 * cross-site form post, so it is judged by the identity header alone.
 */
function isCrossSiteWrite(req: IncomingMessage): boolean {
  if (req.method === "GET" || req.method === "HEAD") return false;
  const site = req.headers["sec-fetch-site"];
  return site !== undefined && site !== "same-origin" && site !== "none";
}

function send(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function createPage(o: PageOptions): PageServer {
  if (typeof o.ownerLogin !== "string" || o.ownerLogin === "") {
    throw new Error("page: ownerLogin must be a non-empty string");
  }
  const { ownerLogin, items, stopFile, agent } = o;

  async function handle(r: PageRequest): Promise<PageResponse> {
    // The identity check runs first. A refused request never reaches a route.
    if (!r.login || r.login !== ownerLogin) return { status: 403, contentType: TEXT, body: "" };

    if (r.method === "GET" && r.path === "/") {
      return { status: 200, contentType: HTML, body: queuePage(await items()) };
    }
    if (r.method === "POST" && r.path === "/stop") {
      // The file is written before the kill. The orchestrator reads it before each run starts.
      await mkdir(dirname(stopFile), { recursive: true });
      await writeFile(stopFile, "");
      await agent.killAll();
      return {
        status: 200,
        contentType: HTML,
        body: noticePage("Stopped. No new run starts, and the running containers are killed."),
      };
    }
    if (r.method === "POST" && r.path === "/resume") {
      await rm(stopFile, { force: true });
      return { status: 200, contentType: HTML, body: noticePage("Runs may start again.") };
    }
    return { status: 404, contentType: TEXT, body: "" };
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? "/";
    const q = target.indexOf("?");
    const path = q === -1 ? target : target.slice(0, q);
    if (isCrossSiteWrite(req)) {
      send(res, 403, TEXT, "");
      return;
    }
    let r: { status: number; contentType: string; body: string };
    try {
      r = await handle({ method: req.method ?? "", path, login: identityOf(req) });
    } catch (err) {
      console.error(`page: request failed: ${err instanceof Error ? err.message : String(err)}`);
      r = { status: 500, contentType: TEXT, body: "internal error\n" };
    }
    send(res, r.status, r.contentType, r.body);
  }

  const server: Server = createServer((req, res) => {
    serve(req, res).catch(() => res.destroy());
  });

  return {
    handle,

    isStopped: () => existsSync(stopFile),

    listen(port = PAGE_PORT, host = "127.0.0.1"): Promise<number> {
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
