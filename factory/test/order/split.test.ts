import { describe, expect, it } from "vitest";
import { splitIssue } from "../../src/order/split";

const base = { repo: "sequeless/sequeless-home", number: 12 };
const parent = "Parent: sequeless/sequeless-home#12";

describe("splitIssue", () => {
  it("gives one draft for each unchecked top-level task, in line order", () => {
    const drafts = splitIssue({
      ...base,
      title: "Big issue",
      body: "Intro text\n\n- [ ] First task\n- [ ] Second task\n* [ ] Third task\n",
    });
    expect(drafts.map((d) => d.title)).toEqual(["First task", "Second task", "Third task"]);
    expect(drafts.map((d) => d.key)).toEqual(["task-1", "task-2", "task-3"]);
  });

  it("skips checked tasks and plain list items", () => {
    const drafts = splitIssue({
      ...base,
      title: "T",
      body: "- [x] Done\n- plain item\n- [ ] Open\n- [X] Also done",
    });
    expect(drafts.map((d) => d.title)).toEqual(["Open"]);
  });

  it("uses indented lines as the body of a task, dedented, and ends the body with the parent line", () => {
    const [d1, d2] = splitIssue({
      ...base,
      title: "T",
      body: "- [ ] One\n  detail a\n    detail b\n\n  detail c\n- [ ] Two",
    });
    expect(d1?.body).toBe(`detail a\n  detail b\n\ndetail c\n\n${parent}`);
    expect(d2?.body).toBe(parent);
  });

  it("ends a task body at the first non-indented, non-blank line", () => {
    const [d1] = splitIssue({
      ...base,
      title: "T",
      body: "- [ ] One\n  inside\nOutside text\n  not inside",
    });
    expect(d1?.body).toBe(`inside\n\n${parent}`);
  });

  it("does not treat an indented task line as a top-level task", () => {
    const drafts = splitIssue({ ...base, title: "T", body: "- [ ] One\n  - [ ] Nested" });
    expect(drafts.map((d) => d.title)).toEqual(["One"]);
  });

  it("handles CRLF line endings", () => {
    const drafts = splitIssue({ ...base, title: "T", body: "- [ ] One\r\n- [ ] Two\r\n" });
    expect(drafts.map((d) => d.title)).toEqual(["One", "Two"]);
  });

  it("gives one draft with the issue title and body when there is no task", () => {
    const drafts = splitIssue({ ...base, title: "  Make   it  fast ", body: "Details here.\n" });
    expect(drafts).toEqual([
      { key: "task-1", title: "Make it fast", body: `Details here.\n\n${parent}` },
    ]);
  });

  it("gives one draft when every task is checked or empty", () => {
    const drafts = splitIssue({ ...base, title: "Whole", body: "- [x] Done\n- [ ]    " });
    expect(drafts.map((d) => d.title)).toEqual(["Whole"]);
  });

  it("gives a body with only the parent line when the issue body is empty", () => {
    const [d] = splitIssue({ ...base, title: "Only title", body: "" });
    expect(d?.body).toBe(parent);
  });

  it("collapses white space in titles and cuts them at 80 characters", () => {
    const long = "x".repeat(100);
    const drafts = splitIssue({
      ...base,
      title: "T",
      body: `- [ ]   spaced    out   title\n- [ ] ${long}`,
    });
    expect(drafts[0]?.title).toBe("spaced out title");
    expect(drafts[1]?.title).toBe("x".repeat(80));
  });

  it("gives 20 drafts maximum", () => {
    const body = Array.from({ length: 30 }, (_, i) => `- [ ] Task ${i + 1}`).join("\n");
    const drafts = splitIssue({ ...base, title: "T", body });
    expect(drafts).toHaveLength(20);
    expect(drafts[19]?.title).toBe("Task 20");
    expect(drafts[19]?.key).toBe("task-20");
  });

  it("keeps text as plain text and does not create HTML", () => {
    const [d] = splitIssue({
      ...base,
      title: "T",
      body: "- [ ] <script>alert(1)</script>\n  <img src=x onerror=y>",
    });
    expect(d?.title).toBe("<script>alert(1)</script>");
    expect(d?.body).toBe(`<img src=x onerror=y>\n\n${parent}`);
  });

  it("gives equal drafts for the same issue twice (same event twice)", () => {
    const issue = { ...base, title: "T", body: "- [ ] A\n  more\n- [ ] B" };
    expect(splitIssue(issue)).toEqual(splitIssue({ ...issue }));
  });

  it("does not change its input", () => {
    const issue = Object.freeze({ ...base, title: "T", body: "- [ ] A" });
    expect(() => splitIssue(issue)).not.toThrow();
  });

  it("gives different keys for different tasks and the parent line names the issue", () => {
    const drafts = splitIssue({ repo: "o/r", number: 7, title: "T", body: "- [ ] A\n- [ ] B" });
    expect(new Set(drafts.map((d) => d.key)).size).toBe(2);
    for (const d of drafts) expect(d.body.endsWith("Parent: o/r#7")).toBe(true);
  });
});
