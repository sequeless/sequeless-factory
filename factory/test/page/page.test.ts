import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkItem } from "../../src/ports";
import { createPage } from "../../src/page/page";

const OWNER = "owner@example.com";

function item(n: number, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: `sequeless/sequeless-home#${n}`,
    issueRepo: "sequeless/sequeless-home",
    issueNumber: n,
    parentNumber: 1,
    title: `title ${n}`,
    body: "",
    targetRepo: "sequeless/sequeless-prototype",
    state: "queued",
    attempts: 0,
    pinned: false,
    prNumber: null,
    ...over,
  };
}

let dir: string;
let stopFile: string;
let kills: number;
let items: WorkItem[];
let closers: Array<() => Promise<void>>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "page-"));
  stopFile = join(dir, "run", "STOP");
  kills = 0;
  items = [item(1), item(2, { pinned: true, state: "spec" })];
  closers = [];
});

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await rm(dir, { recursive: true, force: true });
});

function make() {
  const page = createPage({
    ownerLogin: OWNER,
    items: async () => items,
    stopFile,
    agent: {
      async killAll() {
        kills++;
      },
    },
  });
  closers.push(() => page.close());
  return page;
}

function http(port: number, method: string, path: string, headers: Record<string, string | string[]> = {}) {
  return new Promise<{ status: number; type: string; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () =>
        resolve({ status: res.statusCode!, type: String(res.headers["content-type"] ?? ""), body, headers: res.headers }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("identity (S1-A3)", () => {
  it("gives 403 and no body without a login, with a wrong login, or an empty one", async () => {
    const page = make();
    for (const login of [undefined, "", "other@example.com", OWNER.toUpperCase(), ` ${OWNER}`]) {
      for (const [method, path] of [["GET", "/"], ["POST", "/stop"], ["POST", "/resume"], ["GET", "/nope"]] as const) {
        const r = await page.handle({ method, path, login });
        expect(r.status, `${login} ${method} ${path}`).toBe(403);
        expect(r.body).toBe("");
      }
    }
  });

  it("does not stop anything for a refused request", async () => {
    const page = make();
    await page.handle({ method: "POST", path: "/stop", login: "other@example.com" });
    await page.handle({ method: "POST", path: "/stop" });
    expect(kills).toBe(0);
    expect(existsSync(stopFile)).toBe(false);
    expect(page.isStopped()).toBe(false);
  });

  it("does not remove the STOP file for a refused resume", async () => {
    const page = make();
    await page.handle({ method: "POST", path: "/stop", login: OWNER });
    const r = await page.handle({ method: "POST", path: "/resume", login: "other@example.com" });
    expect(r.status).toBe(403);
    expect(existsSync(stopFile)).toBe(true);
  });

  it("over HTTP, serves only the header Tailscale-User-Login equal to the owner", async () => {
    const page = make();
    const port = await page.listen(0);
    expect(port).toBeGreaterThan(0);

    const none = await http(port, "GET", "/");
    expect(none.status).toBe(403);
    expect(none.body).toBe("");

    const other = await http(port, "GET", "/", { "Tailscale-User-Login": "other@example.com" });
    expect(other.status).toBe(403);
    expect(other.body).toBe("");

    const wrongHeader = await http(port, "GET", "/", { "X-Forwarded-User": OWNER });
    expect(wrongHeader.status).toBe(403);

    const dup = await http(port, "GET", "/", { "Tailscale-User-Login": [OWNER, OWNER] });
    expect(dup.status).toBe(403);

    const ok = await http(port, "GET", "/", { "Tailscale-User-Login": OWNER });
    expect(ok.status).toBe(200);
    expect(ok.type).toContain("text/html");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(ok.headers["content-security-policy"])).toContain("default-src 'none'");
  });

  it("gives the owner 404 for unknown routes and for GET /stop", async () => {
    const page = make();
    for (const [method, path] of [["GET", "/stop"], ["POST", "/"], ["GET", "/other"], ["DELETE", "/"]] as const) {
      expect((await page.handle({ method, path, login: OWNER })).status, `${method} ${path}`).toBe(404);
    }
    expect(page.isStopped()).toBe(false);
    expect(kills).toBe(0);
  });
});

describe("queue", () => {
  it("shows the items in the given order with state and pin", async () => {
    const page = make();
    items = [item(7, { title: "first" }), item(3, { title: "second", pinned: true, state: "spec" })];
    const r = await page.handle({ method: "GET", path: "/", login: OWNER });
    expect(r.status).toBe(200);
    expect(r.contentType).toContain("text/html");
    const a = r.body.indexOf("sequeless/sequeless-home#7");
    const b = r.body.indexOf("sequeless/sequeless-home#3");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(r.body).toContain("first");
    expect(r.body).toContain("second");
    expect(r.body).toContain("spec");
    expect(r.body).toContain("pinned");
    expect(r.body.match(/pinned/g)).toHaveLength(1);
  });

  it("reads the queue on every request", async () => {
    const page = make();
    items = [];
    expect((await page.handle({ method: "GET", path: "/", login: OWNER })).body).toContain("queue is empty");
    items = [item(9, { title: "late" })];
    const r = await page.handle({ method: "GET", path: "/", login: OWNER });
    expect(r.body).toContain("late");
    expect(r.body).not.toContain("queue is empty");
  });
});

describe("plain text (no HTML injection)", () => {
  it("escapes markup in titles and ids", async () => {
    const page = make();
    items = [
      item(1, { title: `<script>alert(1)</script><img src=x onerror="a()">` }),
      item(2, { title: `"><b>bold</b> & 'q'`, id: `x#<i>2</i>` }),
    ];
    const r = await page.handle({ method: "GET", path: "/", login: OWNER });
    expect(r.status).toBe(200);
    expect(r.body).not.toContain("<script");
    expect(r.body).not.toContain("<img");
    expect(r.body).not.toContain("<b>");
    expect(r.body).not.toContain("<i>");
    expect(r.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(r.body).toContain("&quot;");
    expect(r.body).toContain("&amp;");
    expect(r.body).toContain("&#39;q&#39;");
  });

  it("keeps the body of an issue out of the page as markup", async () => {
    const page = make();
    items = [item(1, { body: "<iframe src=//evil></iframe>" })];
    const r = await page.handle({ method: "GET", path: "/", login: OWNER });
    expect(r.body).not.toContain("<iframe");
  });

  it("over HTTP, the served bytes hold no markup from the text", async () => {
    const page = make();
    const port = await page.listen(0);
    items = [item(1, { title: "<svg onload=alert(1)>" })];
    const r = await http(port, "GET", "/", { "Tailscale-User-Login": OWNER });
    expect(r.body).not.toContain("<svg");
    expect(r.body).toContain("&lt;svg");
  });
});

describe("stop switch (S1-A5)", () => {
  it("POST /stop writes the STOP file, kills the containers, and isStopped is true", async () => {
    const page = make();
    expect(page.isStopped()).toBe(false);
    const r = await page.handle({ method: "POST", path: "/stop", login: OWNER });
    expect(r.status).toBe(200);
    expect(existsSync(stopFile)).toBe(true);
    expect(kills).toBe(1);
    expect(page.isStopped()).toBe(true);
  });

  it("is safe to repeat", async () => {
    const page = make();
    await page.handle({ method: "POST", path: "/stop", login: OWNER });
    const r = await page.handle({ method: "POST", path: "/stop", login: OWNER });
    expect(r.status).toBe(200);
    expect(page.isStopped()).toBe(true);
  });

  it("POST /resume removes the file; a missing file is not an error", async () => {
    const page = make();
    await page.handle({ method: "POST", path: "/stop", login: OWNER });
    expect((await page.handle({ method: "POST", path: "/resume", login: OWNER })).status).toBe(200);
    expect(existsSync(stopFile)).toBe(false);
    expect(page.isStopped()).toBe(false);
    expect((await page.handle({ method: "POST", path: "/resume", login: OWNER })).status).toBe(200);
  });

  it("isStopped follows a STOP file that exists before the page starts, or is made by hand", async () => {
    await writeFile(join(dir, "STOP2"), "");
    const page = createPage({ ownerLogin: OWNER, items: async () => [], stopFile: join(dir, "STOP2"), agent: { async killAll() {} } });
    closers.push(() => page.close());
    expect(page.isStopped()).toBe(true);
  });

  it("works over HTTP with the owner header", async () => {
    const page = make();
    const port = await page.listen(0);
    const denied = await http(port, "POST", "/stop");
    expect(denied.status).toBe(403);
    expect(page.isStopped()).toBe(false);
    const ok = await http(port, "POST", "/stop", { "Tailscale-User-Login": OWNER });
    expect(ok.status).toBe(200);
    expect(page.isStopped()).toBe(true);
    expect(kills).toBe(1);
    await http(port, "POST", "/resume", { "Tailscale-User-Login": OWNER });
    expect(page.isStopped()).toBe(false);
  });
});
