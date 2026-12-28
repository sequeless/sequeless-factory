import { describe, expect, it } from "vitest";
import { ITEM_STATES } from "../../src/core/states";
import type { LiveSettings } from "../../src/core/settings";
import type { IntakeEvent, Issue, WorkItem } from "../../src/ports";
import { commentHasEffect, evaluate, rulesFromSettings, type IntakeRules } from "../../src/intake/rules";

const REPO = "sequeless/sequeless-home";
const OWNER = 1001;
const OTHER = 2002;
const BOT = 3003;

const rules: IntakeRules = { intakeRepo: REPO, label: "factory", authorIds: [OWNER], botId: BOT };

function issue(over: Partial<Issue> = {}): Issue {
  return { repo: REPO, number: 7, title: "t", body: "b", authorId: OWNER, labels: ["factory"], open: true, ...over };
}

function opened(over: Partial<IntakeEvent> = {}, issueOver: Partial<Issue> = {}): IntakeEvent {
  return {
    key: `issue:${REPO}#7`,
    kind: "issue_opened",
    repo: REPO,
    issue: issue(issueOver),
    senderId: OWNER,
    ...over,
  };
}

function commentEvent(authorId: number, over: Partial<IntakeEvent> = {}, issueOver: Partial<Issue> = {}): IntakeEvent {
  return {
    key: `comment:${REPO}#99`,
    kind: "issue_comment",
    repo: REPO,
    // A sub-issue: the bot opened it.
    issue: issue({ authorId: BOT, number: 8, ...issueOver }),
    comment: { id: 99, repo: REPO, issueNumber: 8, authorId, body: "go" },
    senderId: authorId,
    ...over,
  };
}

describe("evaluate: issues", () => {
  it("accepts an opened issue from the owner with the label", () => {
    expect(evaluate(opened(), rules)).toEqual({ accept: true });
  });

  it("drops an event whose sender is the bot", () => {
    const d = evaluate(opened({ senderId: BOT }), rules);
    expect(d).toEqual({ accept: false, reason: "bot" });
  });

  it("drops an issue that the bot authored", () => {
    const d = evaluate(opened({}, { authorId: BOT }), rules);
    expect(d.accept).toBe(false);
  });

  it("drops an issue from an author who is not on the list", () => {
    expect(evaluate(opened({ senderId: OTHER }, { authorId: OTHER }), rules)).toEqual({
      accept: false,
      reason: "author",
    });
  });

  it("drops an issue without the label", () => {
    expect(evaluate(opened({}, { labels: [] }), rules)).toEqual({ accept: false, reason: "label" });
    expect(evaluate(opened({}, { labels: ["bug"] }), rules).accept).toBe(false);
  });

  it("matches the label exactly", () => {
    expect(evaluate(opened({}, { labels: ["factory-x"] }), rules).accept).toBe(false);
    expect(evaluate(opened({}, { labels: ["Factory"] }), rules).accept).toBe(false);
    expect(evaluate(opened({}, { labels: ["bug", "factory"] }), rules).accept).toBe(true);
  });

  it("drops an event from another repository", () => {
    const d = evaluate(opened({ repo: "sequeless/other" }, { repo: "sequeless/other" }), rules);
    expect(d).toEqual({ accept: false, reason: "repo" });
  });

  it("accepts an edit by another writer of an issue that the owner opened", () => {
    const e = opened({ kind: "issue_edited", key: `issue-edited:${REPO}#7:d1`, senderId: OTHER });
    expect(evaluate(e, rules)).toEqual({ accept: true });
  });

  it("drops an edit by the owner of an issue from an author not on the list", () => {
    const e = opened({ kind: "issue_edited", key: `issue-edited:${REPO}#7:d1`, senderId: OWNER }, { authorId: OTHER });
    expect(evaluate(e, rules)).toEqual({ accept: false, reason: "author" });
  });

  it("drops everything when the author list is empty", () => {
    expect(evaluate(opened(), { ...rules, authorIds: [] }).accept).toBe(false);
  });
});

describe("evaluate: comments", () => {
  it("accepts a comment from the owner on a sub-issue that the bot opened", () => {
    expect(evaluate(commentEvent(OWNER), rules)).toEqual({ accept: true });
  });

  it("drops a comment from another account, also on an issue of the owner", () => {
    const e = commentEvent(OTHER, {}, { authorId: OWNER });
    expect(evaluate(e, rules)).toEqual({ accept: false, reason: "author" });
  });

  it("drops a comment from the bot", () => {
    expect(evaluate(commentEvent(BOT), rules)).toEqual({ accept: false, reason: "bot" });
  });

  it("drops a comment on an issue without the label", () => {
    expect(evaluate(commentEvent(OWNER, {}, { labels: [] }), rules)).toEqual({ accept: false, reason: "label" });
  });

  it("drops a comment whose sender is the bot, even if the comment author is the owner", () => {
    expect(evaluate(commentEvent(OWNER, { senderId: BOT }), rules).accept).toBe(false);
  });
});

describe("commentHasEffect", () => {
  const base: WorkItem = {
    id: `${REPO}#8`,
    issueRepo: REPO,
    issueNumber: 8,
    parentNumber: 7,
    title: "t",
    body: "b",
    targetRepo: "sequeless/sequeless-prototype",
    state: "blocked",
    attempts: 1,
    pinned: false,
    prNumber: null,
  };

  it("is true only when the item is blocked", () => {
    for (const state of ITEM_STATES) {
      expect(commentHasEffect({ ...base, state }), state).toBe(state === "blocked");
    }
  });

  it("is false when there is no item", () => {
    expect(commentHasEffect(undefined)).toBe(false);
  });
});

describe("rulesFromSettings", () => {
  it("takes the repository, label, author list and bot from the settings", () => {
    const s: LiveSettings = {
      org: "sequeless",
      intakeRepo: REPO,
      targetRepo: "sequeless/sequeless-prototype",
      label: "factory",
      slots: 1,
      attempts: 1,
      runTimeoutMin: 60,
      model: "qwen-agent:latest",
      mode: "gcp",
      ownerLogin: "owner",
      authorIds: [OWNER, 5],
      botId: BOT,
      projectNumber: 1,
      ollamaBase: "http://x",
    };
    expect(rulesFromSettings(s)).toEqual({ intakeRepo: REPO, label: "factory", authorIds: [OWNER, 5], botId: BOT });
  });
});
