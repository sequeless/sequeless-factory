import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createEgressProxy, isAllowed } from "../../src/egress/proxy";

interface Seen {
  method?: string | undefined;
  url?: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

const servers: Server[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (servers.length) {
    const s = servers.pop()!;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

async function listen(s: Server): Promise<number> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
}

async function upstream(
  reply: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void = (_q, res, b) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ echo: b }));
  },
): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      reply(req, res, body);
    });
  });
  const port = await listen(s);
  return { base: `http://127.0.0.1:${port}`, seen };
}

async function proxyFor(base: string): Promise<number> {
  const p = createEgressProxy({ upstream: base });
  const port = await p.listen(0);
  closers.push(() => p.close());
  return port;
}

interface Res {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

function send(
  port: number,
  method: string,
  target: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: target, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("isAllowed", () => {
  it("allows GET, HEAD and POST on /api/<name>", () => {
    expect(isAllowed("POST", "/api/chat")).toBe(true);
    expect(isAllowed("POST", "/api/generate?x=1")).toBe(true);
    expect(isAllowed("GET", "/api/tags")).toBe(true);
    expect(isAllowed("HEAD", "/api/version")).toBe(true);
    expect(isAllowed("POST", "/api/embed")).toBe(true);
  });

  it("rejects other paths", () => {
    for (const p of ["/", "/api", "/api/", "/apix/chat", "/API/chat", "/v1/models", "/v1/chat/completions", "/admin", "/api2/x", "//api/chat"]) {
      expect(isAllowed("POST", p), p).toBe(false);
    }
  });

  it("rejects dot segments, encoding, backslash and empty segments", () => {
    for (const p of [
      "/api/../admin",
      "/api/./chat",
      "/api/%2e%2e/admin",
      "/api/%2E%2E/admin",
      "/api/chat%2f..%2fx",
      "/api/chat%00",
      "/api\\chat",
      "/api/..\\admin",
      "/api//chat",
      "/api/chat/../../x",
      "/api/chat%0d%0a",
    ]) {
      expect(isAllowed("POST", p), p).toBe(false);
    }
  });

  it("rejects model management", () => {
    for (const n of ["pull", "push", "create", "delete", "copy"]) {
      expect(isAllowed("POST", `/api/${n}`), n).toBe(false);
      expect(isAllowed("GET", `/api/${n}?x=1`), n).toBe(false);
    }
  });

  it("rejects other methods, case-sensitively", () => {
    for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS", "CONNECT", "TRACE", "post", "get"]) {
      expect(isAllowed(m, "/api/chat"), m).toBe(false);
    }
  });
});

describe("createEgressProxy options", () => {
  it("rejects an upstream that is not plain http(s) without user info", () => {
    expect(() => createEgressProxy({ upstream: "" })).toThrow();
    expect(() => createEgressProxy({ upstream: "not a url" })).toThrow();
    expect(() => createEgressProxy({ upstream: "ftp://host:11434" })).toThrow();
    expect(() => createEgressProxy({ upstream: "http://user:pw@host:11434" })).toThrow();
    expect(() => createEgressProxy({ upstream: "http://llm-proxy.tail1234.ts.net:11434" })).not.toThrow();
  });

  it("implements the Egress port with the same decision", async () => {
    const p = createEgressProxy({ upstream: "http://127.0.0.1:1" });
    expect(await p.handle({ method: "POST", path: "/api/chat", headers: {} })).toEqual({ status: 200 });
    expect(await p.handle({ method: "POST", path: "/admin", headers: {} })).toEqual({ status: 403 });
    expect(await p.handle({ method: "DELETE", path: "/api/chat", headers: {} })).toEqual({ status: 403 });
  });
});

describe("forwarding", () => {
  it("forwards method, path, query and body, and returns the upstream answer", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    const res = await send(port, "POST", "/api/chat?stream=false", '{"model":"m"}', {
      "content-type": "application/json",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ echo: '{"model":"m"}' });
    expect(res.headers["content-type"]).toContain("application/json");
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]!.method).toBe("POST");
    expect(up.seen[0]!.url).toBe("/api/chat?stream=false");
    expect(up.seen[0]!.body).toBe('{"model":"m"}');
  });

  it("forwards GET /api/tags", async () => {
    const up = await upstream((_q, res) => {
      res.writeHead(200);
      res.end("tags");
    });
    const port = await proxyFor(up.base);
    const res = await send(port, "GET", "/api/tags");
    expect(res).toMatchObject({ status: 200, body: "tags" });
  });

  it("passes the upstream status through", async () => {
    const up = await upstream((_q, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no model");
    });
    const port = await proxyFor(up.base);
    const res = await send(port, "POST", "/api/chat", "{}");
    expect(res).toMatchObject({ status: 404, body: "no model" });
  });

  it("forwards a large body intact", async () => {
    const up = await upstream((_q, res, b) => {
      res.writeHead(200);
      res.end(String(b.length));
    });
    const port = await proxyFor(up.base);
    const big = "x".repeat(2_000_000);
    const res = await send(port, "POST", "/api/generate", big);
    expect(res.body).toBe("2000000");
  });

  it("streams the response without buffering it", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const up = await upstream((_q, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write('{"n":1}\n');
      void gate.then(() => res.end('{"n":2}\n'));
    });
    const port = await proxyFor(up.base);
    const first = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/chat" }, (res) => {
        res.once("data", (c) => {
          resolve(String(c));
          finish();
          res.resume();
        });
      });
      req.on("error", reject);
      req.end("{}");
    });
    expect(first).toBe('{"n":1}\n');
  });

  it("does not follow a redirect from the upstream", async () => {
    const other = await upstream();
    const up = await upstream((_q, res) => {
      res.writeHead(302, { location: `${other.base}/api/chat` });
      res.end();
    });
    const port = await proxyFor(up.base);
    const res = await send(port, "POST", "/api/chat", "{}");
    expect(res.status).toBe(302);
    expect(other.seen).toHaveLength(0);
  });
});

describe("rejection", () => {
  it("gives 403 and never calls the upstream for a path outside /api/", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    for (const p of ["/", "/admin", "/v1/models", "/api", "/api/", "/metrics", "/api/pull", "/api/delete"]) {
      const res = await send(port, "POST", p, "{}");
      expect(res.status, p).toBe(403);
    }
    expect(up.seen).toHaveLength(0);
  });

  it("gives 403 for traversal and encoded escapes, with no upstream call", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    for (const p of ["/api/../admin", "/api/%2e%2e/admin", "/api/chat%2f..%2fx", "/api//chat", "/api/chat/../../x"]) {
      const res = await send(port, "GET", p);
      expect(res.status, p).toBe(403);
    }
    expect(up.seen).toHaveLength(0);
  });

  it("gives 403 for methods other than GET, HEAD and POST", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await send(port, m, "/api/chat", "{}");
      expect(res.status, m).toBe(403);
    }
    expect(up.seen).toHaveLength(0);
  });

  it("ignores an absolute-form target that names another host", async () => {
    const up = await upstream();
    const other = await upstream();
    const port = await proxyFor(up.base);
    const res = await send(port, "GET", `${other.base}/api/tags`);
    expect(res.status).toBe(403);
    expect(other.seen).toHaveLength(0);
    expect(up.seen).toHaveLength(0);
  });

  it("ignores the Host header of the request when it picks the upstream", async () => {
    const up = await upstream();
    const other = await upstream();
    const port = await proxyFor(up.base);
    await send(port, "GET", "/api/tags", undefined, { host: other.base.replace("http://", "") });
    expect(other.seen).toHaveLength(0);
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]!.headers.host).toBe(up.base.replace("http://", ""));
  });
});

describe("no key", () => {
  it("adds no credential header and removes the ones from the runner", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    await send(port, "POST", "/api/chat", "{}", {
      authorization: "Bearer runner-secret",
      cookie: "a=b",
      "proxy-authorization": "Basic eA==",
      "x-forwarded-for": "10.0.0.9",
      "x-custom": "kept",
    });
    const h = up.seen[0]!.headers;
    expect(h.authorization).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h["proxy-authorization"]).toBeUndefined();
    expect(h["x-forwarded-for"]).toBeUndefined();
    expect(h["x-custom"]).toBe("kept");
  });

  it("sends no Authorization or key header when the runner sent none", async () => {
    const up = await upstream();
    const port = await proxyFor(up.base);
    await send(port, "GET", "/api/tags");
    const names = Object.keys(up.seen[0]!.headers).join(",").toLowerCase();
    expect(names).not.toMatch(/authorization|api-key|apikey|token|cookie/);
  });
});

describe("failure", () => {
  it("gives 502 when the upstream is unreachable", async () => {
    const dead = createServer();
    const port0 = await listen(dead);
    await new Promise((r) => dead.close(r));
    const port = await proxyFor(`http://127.0.0.1:${port0}`);
    const res = await send(port, "POST", "/api/chat", "{}");
    expect(res.status).toBe(502);
  });

  it("close() stops the listener", async () => {
    const p = createEgressProxy({ upstream: "http://127.0.0.1:1" });
    const port = await p.listen(0);
    await p.close();
    await expect(send(port, "GET", "/api/tags")).rejects.toThrow();
  });
});
