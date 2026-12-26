import type { Issue } from "../ports";

/** One sub-issue to create. The same issue always gives the same drafts and keys. */
export interface SubIssueDraft {
  key: string;
  title: string;
  body: string;
}

const MAX_DRAFTS = 20;
const MAX_TITLE_CHARS = 80;

/** An unchecked top-level task: `- [ ] text` or `* [ ] text`. Checked tasks do not match. */
const TASK_LINE = /^[-*] \[ \](?=\s|$)(.*)$/;
/** A line that belongs to the task above it. */
const INDENTED = /^[ \t]/;

/**
 * Splits an issue into sub-issue drafts. Each unchecked top-level task is one draft, with its
 * indented lines as the body. An issue with no task gives one draft with the issue's own title
 * and body. Text stays plain text: nothing here creates HTML.
 */
export function splitIssue(issue: Pick<Issue, "repo" | "number" | "title" | "body">): SubIssueDraft[] {
  const parentLine = `Parent: ${issue.repo}#${issue.number}`;
  const lines = issue.body.split(/\r\n|\r|\n/);

  const found: { title: string; body: string }[] = [];
  for (let i = 0; i < lines.length && found.length < MAX_DRAFTS; i++) {
    const match = TASK_LINE.exec(lines[i] ?? "");
    if (match === null) continue;
    const title = cleanTitle(match[1] ?? "");
    if (title === "") continue;

    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? "";
      if (!isBlank(next) && !INDENTED.test(next)) break;
      body.push(next);
    }
    found.push({ title, body: withParent(dedent(body), parentLine) });
  }

  if (found.length === 0) {
    return [
      {
        key: "task-1",
        title: cleanTitle(issue.title),
        body: withParent(trimBlankEdges(lines), parentLine),
      },
    ];
  }
  return found.map((d, i) => ({ key: `task-${i + 1}`, title: d.title, body: d.body }));
}

/** Collapses white space and cuts the title at 80 characters. */
function cleanTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return Array.from(collapsed).slice(0, MAX_TITLE_CHARS).join("").trimEnd();
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

/** Drops leading and trailing blank lines and empties the blank lines in between. */
function trimBlankEdges(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && isBlank(lines[start] ?? "")) start++;
  while (end > start && isBlank(lines[end - 1] ?? "")) end--;
  return lines.slice(start, end).map((line) => (isBlank(line) ? "" : line));
}

/** Removes the indent that all non-blank lines share. */
function dedent(lines: readonly string[]): string[] {
  const trimmed = trimBlankEdges(lines);
  let cut = Infinity;
  for (const line of trimmed) {
    if (!isBlank(line)) cut = Math.min(cut, leadingWhitespace(line));
  }
  return trimmed.map((line) => (isBlank(line) ? "" : line.slice(cut)));
}

function leadingWhitespace(line: string): number {
  return line.match(/^[ \t]*/)?.[0].length ?? 0;
}

/** The body text, then the parent line. A body with no text is the parent line alone. */
function withParent(lines: readonly string[], parentLine: string): string {
  const text = lines.join("\n");
  return text === "" ? parentLine : `${text}\n\n${parentLine}`;
}
