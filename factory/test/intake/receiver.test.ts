import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../../src/doubles";
import { createReceiver } from "../../src/intake/receiver";
import type { IntakeRules } from "../../src/intake/rules";
import { verifyWebhookSignature } from "../../src/intake/signature";
import type { Store } from "../../src/ports";

const REPO = "sequeless/sequeless-home";
const OWNER = 1001;
const OTHER = 2002;
const BOT = 3003;
const SECRET = "s3cret";
const rules: IntakeRules = { intakeRepo: REPO, label: "factory", authorIds: [OWNER], botId: BOT };

const sign = (body: string | Buffer, secret = SECRET): string =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describe("verifyWebhookSignature", () => {
  const body = '{"a":1}';

  it("accepts the HMAC-SHA256 of the exact body, as string or Buffer", () => {
    expect(verifyWebhookSignature(SECRET, body, sign(body))).toBe(true);
    expect(verifyWebhookSignature(SECRET, Buffer.from(body), sign(body))).toBe(true);
  });

  it("rejects a wrong secret and a changed body", () => {
    expect(verifyWebhookSignature(SECRET, body, sign(body, "other"))).toBe(false);
    expect(verifyWebhookSignature(SECRET, body + " ", sign(body))).toBe(false);
  });

  it("rejects a missing, empty or malformed header without throwing", () => {
    const good = sign(body);
    const hex = good.slice("sha256=".length);
    for (const h of [
      undefined,
      "",
      "sha256=",
      hex, // no prefix
      "sha1=" + hex,
      "sha256=" + hex.slice(0, -2), // short
      "sha256=" + hex + "00", // long
      "sha256=" + "z".repeat(64), // not hex
    ]) {
      expect(verifyWebhookSignature(SECRET, body, h), String(h)).toBe(false);
    }
  });

  it("rejects an empty secret, even with a matching signature", () => {
    expect(verifyWebhookSignature("", body, sign(body, ""))).toBe(false);
  });
});

function issuePayload(over: { action?: string; authorId?: number; senderId?: number; labels?: string[]; repo?: string; body?: string; pr?: boolean } = {}) {
  return {
    action: over.action ?? "opened",
    repository: { full_name: over.repo ?? REPO },
    sender: { id: over.senderId ?? OWNER },
    issue: {
      number: 7,
      title: "Title",
      body: over.body ?? "Body",
      state: "open",
      user: { id: over.authorId ?? OWNER },
      labels: (over.labels ?? ["factory"]).map((name) => ({ name })),
      ...(over.pr ? { pull_request: { url: "x" } } : {}),
    },
  };
}

function commentPayload(over: { action?: string; commentAuthor?: number; senderId?: number; issueAuthor?: number; labels?: string[]; pr?: boolean } = {}) {
  const author = over.commentAuthor ?? OWNER;
  return {
    action: over.action ?? "created",
    repository: { full_name: REPO },
    sender: { id: over.senderId ?? author },
    issue: {
      number: 8,
      title: "Sub",
      body: "sub body",
      state: "open",
      user: { id: over.issueAuthor ?? BOT },
      labels: (over.labels ?? ["factory"]).map((name) => ({ name })),
      ...(over.pr ? { pull_request: { url: "x" } } : {}),
    },
    comment: { id: 99, body: "go on", user: { id: author } },
  };
}

function setup(store: Store = createMemoryStore()) {
  const receiver = createReceiver({ secret: SECRET, rules, store });
  let n = 0;
  const send = (
    event: string | undefined,
    payload: unknown,
    o: { secret?: string; headers?: Record<string, string>; raw?: string; delivery?: string | null } = {},
  ) => {
    const raw = o.raw ?? JSON.stringify(payload);
    const headers: Record<string, string> = {
      "x-hub-signature-256": sign(raw, o.secret),
      "x-github-delivery": o.delivery === null ? "" : (o.delivery ?? `d${++n}`),
      ...(event === undefined ? {} : { "x-github-event": event }),
      ...o.headers,
    };
    if (o.delivery === null) delete headers["x-github-delivery"];
    return receiver.handle({ headers, body: Buffer.from(raw) });
  };
  return { store, receiver, send };
}

describe("receiver: signature", () => {
  it("returns 401 and enqueues nothing for a bad secret", async () => {
    const { store, send } = setup();
    const r = await send("issues", issuePayload(), { secret: "wrong" });
    expect(r.status).toBe(401);
    expect(await store.pendingEvents()).toEqual([]);
  });

  it("returns 401 for a missing signature header, even for a ping", async () => {
    const { store, receiver } = setup();
    const raw = JSON.stringify(issuePayload());
    const r = await receiver.handle({ headers: { "x-github-event": "issues", "x-github-delivery": "d" }, body: Buffer.from(raw) });
    expect(r.status).toBe(401);
    const p = await receiver.handle({ headers: { "x-github-event": "ping", "x-github-delivery": "d" }, body: Buffer.from("{}") });
    expect(p.status).toBe(401);
    expect(await store.pendingEvents()).toEqual([]);
  });

  it("checks the signature before it parses: unsigned invalid JSON is 401, not 400", async () => {
    const { send } = setup();
    expect((await send("issues", null, { raw: "{not json", secret: "wrong" })).status).toBe(401);
  });

  it("reads header names without case", async () => {
    const { store, receiver } = setup();
    const raw = JSON.stringify(issuePayload());
    const r = await receiver.handle({
      headers: { "X-Hub-Signature-256": sign(raw), "X-GitHub-Event": "issues", "X-GitHub-Delivery": "d1" },
      body: raw,
    });
    expect(r.status).toBe(202);
    expect(await store.pendingEvents()).toHaveLength(1);
  });

  it("returns 400 for signed invalid JSON and for a missing event header", async () => {
    const { store, send } = setup();
    expect((await send("issues", null, { raw: "{not json" })).status).toBe(400);
    expect((await send(undefined, issuePayload())).status).toBe(400);
    expect(await store.pendingEvents()).toEqual([]);
  });
});

describe("receiver: accepted events", () => {
  it("enqueues an opened issue from the owner", async () => {
    const { store, send } = setup();
    const r = await send("issues", issuePayload());
    expect(r.status).toBe(202);
    const pending = await store.pendingEvents();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      key: `issue:${REPO}#7`,
      kind: "issue_opened",
      repo: REPO,
      senderId: OWNER,
      issue: { repo: REPO, number: 7, title: "Title", body: "Body", authorId: OWNER, labels: ["factory"], open: true },
    });
  });

  it("enqueues an edited issue, with its own key per delivery", async () => {
    const { store, send } = setup();
    expect((await send("issues", issuePayload({ action: "edited" }), { delivery: "dA" })).status).toBe(202);
    expect((await send("issues", issuePayload({ action: "edited" }), { delivery: "dB" })).status).toBe(202);
    const pending = await store.pendingEvents();
    expect(pending.map((e) => e.kind)).toEqual(["issue_edited", "issue_edited"]);
    expect(new Set(pending.map((e) => e.key)).size).toBe(2);
  });

  it("enqueues an edit by another writer of an issue of the owner", async () => {
    const { store, send } = setup();
    expect((await send("issues", issuePayload({ action: "edited", senderId: OTHER }))).status).toBe(202);
    expect(await store.pendingEvents()).toHaveLength(1);
  });

  it("enqueues an issue_comment from the owner", async () => {
    const { store, send } = setup();
    const r = await send("issue_comment", commentPayload());
    expect(r.status).toBe(202);
    const [e] = await store.pendingEvents();
    expect(e).toMatchObject({
      key: `comment:${REPO}#99`,
      kind: "issue_comment",
      senderId: OWNER,
      comment: { id: 99, repo: REPO, issueNumber: 8, authorId: OWNER, body: "go on" },
      issue: { number: 8, authorId: BOT },
    });
  });

  it("accepts an issue_comment on a pull request", async () => {
    const { store, send } = setup();
    expect((await send("issue_comment", commentPayload({ pr: true }))).status).toBe(202);
    expect(await store.pendingEvents()).toHaveLength(1);
  });

  it("keeps the text of an issue as it came (no HTML escaping or rendering)", async () => {
    const { store, send } = setup();
    const body = '<img src=x onerror=alert(1)> & "quotes"';
    await send("issues", issuePayload({ body }));
    const [e] = await store.pendingEvents();
    expect(e!.issue.body).toBe(body);
  });

  it("keeps events in the queue until they are acknowledged", async () => {
    const { store, send } = setup();
    await send("issues", issuePayload());
    await send("issue_comment", commentPayload());
    const [a, b] = await store.pendingEvents();
    expect([a!.kind, b!.kind]).toEqual(["issue_opened", "issue_comment"]);
    await store.ackEvent(a!.key);
    expect((await store.pendingEvents()).map((e) => e.key)).toEqual([b!.key]);
  });

  it("enqueues a repeated delivery once", async () => {
    const { store, send } = setup();
    expect((await send("issues", issuePayload())).status).toBe(202);
    expect((await send("issues", issuePayload())).status).toBe(200);
    expect(await store.pendingEvents()).toHaveLength(1);
  });

  it("does not enqueue again after the first one was acknowledged", async () => {
    const { store, send } = setup();
    await send("issues", issuePayload());
    const [e] = await store.pendingEvents();
    await store.ackEvent(e!.key);
    expect((await send("issues", issuePayload())).status).toBe(200);
    expect(await store.pendingEvents()).toEqual([]);
  });
});

describe("receiver: dropped events", () => {
  const dropped = async (event: string, payload: unknown) => {
    const { store, send } = setup();
    const r = await send(event, payload);
    expect(r.status).toBe(200);
    expect(await store.pendingEvents()).toEqual([]);
  };

  it("drops an event from the bot", () => dropped("issues", issuePayload({ senderId: BOT })));
  it("drops an issue authored by the bot", () => dropped("issues", issuePayload({ authorId: BOT, senderId: OWNER })));
  it("drops an author who is not on the list", () => dropped("issues", issuePayload({ authorId: OTHER, senderId: OTHER })));
  it("drops an issue without the label", () => dropped("issues", issuePayload({ labels: ["bug"] })));
  it("drops an event from another repository", () => dropped("issues", issuePayload({ repo: "sequeless/other" })));
  it("drops a comment from another account", () => dropped("issue_comment", commentPayload({ commentAuthor: OTHER })));
  it("drops a comment from another account on an issue of the owner", () =>
    dropped("issue_comment", commentPayload({ commentAuthor: OTHER, issueAuthor: OWNER })));
  it("drops a comment from the bot", () => dropped("issue_comment", commentPayload({ commentAuthor: BOT })));
  it("drops a comment on an issue without the label", () => dropped("issue_comment", commentPayload({ labels: [] })));
  it("drops a comment on a pull request from another account", () =>
    dropped("issue_comment", commentPayload({ commentAuthor: OTHER, pr: true })));

  it("ignores actions and events that S1 does not use", async () => {
    await dropped("issues", issuePayload({ action: "closed" }));
    await dropped("issues", issuePayload({ action: "labeled" }));
    await dropped("issue_comment", commentPayload({ action: "edited" }));
    await dropped("issue_comment", commentPayload({ action: "deleted" }));
    await dropped("pull_request", issuePayload());
    await dropped("ping", { zen: "x" });
  });
});

describe("receiver: failures and limits", () => {
  it("returns 500 when the Store cannot enqueue, so that the poll can recover the event", async () => {
    const base = createMemoryStore();
    const store: Store = {
      ...base,
      enqueueEvent: async () => {
        throw new Error("disk full");
      },
    };
    const { send } = setup(store);
    expect((await send("issues", issuePayload())).status).toBe(500);
  });

  it("only enqueues: it needs a secret, rules and a Store, and nothing else", async () => {
    // No tracker and no token are passed, and the call still works.
    const { send } = setup();
    expect((await send("issues", issuePayload())).status).toBe(202);
    const src = readFileSync(new URL("../../src/intake/receiver.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/fetch\s*\(|tracker|authorization|GITHUB_TOKEN|process\.env/i);
  });
});
