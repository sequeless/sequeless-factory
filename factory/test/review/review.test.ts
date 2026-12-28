import { describe, expect, it, vi } from "vitest";
import type { ReviewClient, ReviewRequest } from "../../src/ports";
import { createReviewer } from "../../src/review";

const request: ReviewRequest = {
  itemId: "sequeless/sequeless-home#7",
  diff: "+ src/App.java: hello",
  specSummary: "S3-A1: it works.",
  sendBacksUsed: 0,
};

function fakeClient(reply: string | (() => Promise<string>)): ReviewClient & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async complete(prompt: string) {
      prompts.push(prompt);
      return typeof reply === "function" ? reply() : reply;
    },
  };
}

describe("createReviewer", () => {
  it("refuses the builder model as the reviewer model", () => {
    expect(() =>
      createReviewer({ client: fakeClient(""), model: "qwen-agent:latest", builderModel: "qwen-agent:latest" }),
    ).toThrow();
  });

  it("gives a reviewer for a different model", () => {
    expect(() =>
      createReviewer({ client: fakeClient(""), model: "reviewer:latest", builderModel: "qwen-agent:latest" }),
    ).not.toThrow();
  });

  it("sends one prompt with the item id, diff and spec summary", async () => {
    const client = fakeClient("verdict: pass");
    await createReviewer({ client, model: "reviewer:latest", builderModel: "builder:latest" }).review(request);
    expect(client.prompts).toHaveLength(1);
    expect(client.prompts[0]).toContain(request.itemId);
    expect(client.prompts[0]).toContain(request.diff);
    expect(client.prompts[0]).toContain(request.specSummary);
  });

  it("parses a pass verdict and keeps the other lines as notes", async () => {
    const reviewer = createReviewer({
      client: fakeClient("Looks fine.\nverdict: pass\nNo issues."),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    expect(await reviewer.review(request)).toEqual({ verdict: "pass", notes: "Looks fine.\nNo issues." });
  });

  it("parses a send-back verdict case-insensitively", async () => {
    const reviewer = createReviewer({
      client: fakeClient("Verdict:   Send-Back  \nThe test is missing."),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    expect(await reviewer.review(request)).toEqual({ verdict: "send-back", notes: "The test is missing." });
  });

  it("fails safe to send-back when the reply has no verdict", async () => {
    const reviewer = createReviewer({
      client: fakeClient("I think it is fine, probably."),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    const out = await reviewer.review(request);
    expect(out.verdict).toBe("send-back");
    expect(out.notes.length).toBeGreaterThan(0);
  });

  it("clamps a second send-back to pass, with the limit in the notes", async () => {
    const reviewer = createReviewer({
      client: fakeClient("verdict: send-back\nStill broken."),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    const out = await reviewer.review({ ...request, sendBacksUsed: 1 });
    expect(out.verdict).toBe("pass");
    expect(out.notes).toContain("send-back limit reached");
  });

  it("keeps a first send-back as send-back", async () => {
    const reviewer = createReviewer({
      client: fakeClient("verdict: send-back\nFix it."),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    expect((await reviewer.review(request)).verdict).toBe("send-back");
  });

  it("propagates a client error", async () => {
    const reviewer = createReviewer({
      client: fakeClient(async () => {
        throw new Error("model down");
      }),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    await expect(reviewer.review(request)).rejects.toThrow("model down");
  });

  it("does not change its request", async () => {
    const req = Object.freeze({ ...request });
    const reviewer = createReviewer({
      client: fakeClient("verdict: pass"),
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    await expect(reviewer.review(req)).resolves.toEqual({ verdict: "pass", notes: "" });
  });

  it("uses vi.fn-friendly clients", async () => {
    const complete = vi.fn(async () => "verdict: pass");
    const reviewer = createReviewer({
      client: { complete },
      model: "reviewer:latest",
      builderModel: "builder:latest",
    });
    await reviewer.review(request);
    expect(complete).toHaveBeenCalledOnce();
  });
});
