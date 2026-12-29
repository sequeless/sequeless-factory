// Pure helpers for a spec run: the check of the agent output, the branch name, the prompt and the PR body.
// The agent output is untrusted. Nothing here runs it, and nothing here treats its text as evidence.
import type { FileChange, WorkItem } from "../ports";

/** Exactly one README of a spec directory: docs/specs/<name>/README.md. */
const SPEC_README = /^docs\/specs\/[^/]+\/README\.md$/;
/** A yaml line `kind: value`, with an optional list dash. The value keeps any leading white space. */
const KIND_LINE = /^\s*(?:-\s+)?kind:(.*)$/;
const KINDS: ReadonlySet<string> = new Set(["test", "owner", "jml", "tla"]);

/**
 * Checks the files that an agent returned. The result lists the errors; an empty list means valid.
 * Pure: it does not change its input and never throws.
 */
export function validateSpecFiles(files: readonly FileChange[]): string[] {
  if (!Array.isArray(files) || files.length === 0) return ["no file"];

  const errors: string[] = [];
  const readmes: FileChange[] = [];
  for (const f of files) {
    const path: unknown = f?.path;
    if (typeof path !== "string" || path === "") {
      errors.push("a path is empty or not text");
      continue;
    }
    errors.push(...pathErrors(path));
    if (SPEC_README.test(path)) readmes.push(f);
  }

  const readme = readmes[0];
  if (readmes.length !== 1 || readme === undefined) {
    errors.push("expected exactly one docs/specs/<name>/README.md");
  } else {
    errors.push(...checkReadme(readme.content));
  }
  return errors;
}

/** The errors of one path. An empty list means the path passes these checks. */
function pathErrors(path: string): string[] {
  const errors: string[] = [];
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) errors.push("a path is absolute");
  if (path.includes("\\")) errors.push("a path has a backslash");
  const segments = path.split("/");
  // "." is refused too: "./.github/x" would otherwise pass the .github check below.
  if (segments.includes(".") || segments.includes("..")) errors.push("a path has a . or .. segment");
  if (segments.includes("")) errors.push("a path has an empty segment");
  if (path === ".github" || path.startsWith(".github/")) errors.push("a path is in .github");
  return errors;
}

/** The title, the yaml block and the kinds of the checks. */
function checkReadme(content: unknown): string[] {
  if (typeof content !== "string") return ["README is not text"];

  const lines = content.split(/\r?\n/);
  const errors: string[] = [];
  const first = lines.find((line) => line.trim() !== "");
  if (!first?.startsWith("# ")) errors.push("README does not start with a title");

  const block = yamlBlock(lines);
  if (block === undefined) return [...errors, "README has no yaml block"];

  let tests = 0;
  for (const line of block) {
    const match = KIND_LINE.exec(line);
    if (match === null) continue;
    // The value keeps its leading white space here; the trim below removes it. `\s#`, not `\s+#`:
    // `\s+#` scans a long run of spaces once per start position (quadratic on agent output).
    const kind = (match[1] ?? "").replace(/\s#.*$/, "").trim().replace(/^["']|["']$/g, "");
    if (!KINDS.has(kind)) errors.push("a check has an unknown kind");
    else if (kind === "test") tests++;
  }
  if (tests === 0) errors.push("no check with kind: test");
  return errors;
}

/** The lines between the first ```yaml fence and the next closing fence, or undefined. */
function yamlBlock(lines: readonly string[]): string[] | undefined {
  const open = lines.findIndex((line) => line.trim() === "```yaml");
  if (open === -1) return undefined;
  const close = lines.findIndex((line, i) => i > open && line.trim() === "```");
  if (close === -1) return undefined;
  return lines.slice(open + 1, close);
}

/** The branch of the draft PR. Each character outside [A-Za-z0-9_.-] becomes "-". */
export function specBranch(itemId: string): string {
  return "factory/" + itemId.replace(/[^A-Za-z0-9_.-]/g, "-");
}

/**
 * The task prompt: the title, the body and the target repository. It names no credential and
 * no model endpoint. The body is passed as it is.
 */
export function specPrompt(item: Pick<WorkItem, "id" | "title" | "body">, targetRepo: string): string {
  return [
    "Write the spec for one work item of the factory.",
    'Answer with one JSON object: {"files": [{"path": string, "content": string}], "log": string}.',
    "Put the spec in docs/specs/<name>/README.md, in the spec format: a title, then one yaml block with the checks.",
    "Each check has an id, a says sentence, a kind (test, owner, jml or tla) and targets. Write at least one kind: test check.",
    "Put each acceptance test at the path where the build runs it. Do not write under .github/.",
    `Target repository: ${targetRepo}`,
    `Work item: ${item.id}`,
    "",
    "Title:",
    item.title,
    "",
    "Body:",
    item.body,
  ].join("\n");
}

/**
 * The build task: the spec files of the item (as returned by its spec run) and the title and body. The agent
 * writes code only; the factory checks the commit and runs the tests in the clean container, not the agent.
 */
export function buildPrompt(
  item: Pick<WorkItem, "id" | "title" | "body">,
  targetRepo: string,
  spec: readonly FileChange[],
): string {
  return [
    "Write the code for one work item of the factory. Make the tests of the spec below pass.",
    'Answer with one JSON object: {"files": [{"path": string, "content": string}], "log": string}.',
    "Write code files only. Do not change the spec files, the build files (pom.xml, package.json, and the like) or anything under .github/.",
    `Target repository: ${targetRepo}`,
    `Work item: ${item.id}`,
    "",
    "Spec files:",
    ...spec.flatMap((f) => [`--- ${f.path}`, f.content]),
    "",
    "Title:",
    item.title,
    "",
    "Body:",
    item.body,
  ].join("\n");
}

/** The PR body. It names the files and the item, and holds no text from the issue. */
export function specPrBody(item: Pick<WorkItem, "issueRepo" | "issueNumber" | "parentNumber">, files: readonly FileChange[]): string {
  return [
    `Draft spec PR for ${item.issueRepo}#${item.issueNumber} (parent #${item.parentNumber}).`,
    "",
    "The factory opened this PR with the spec commit only. Files:",
    ...files.map((f) => `- ${f.path}`),
  ].join("\n");
}
