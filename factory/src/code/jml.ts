// JML-1: pure text rule that finds JML `assume` annotations in Java content.
// Only block annotations (/*@ ... @*/, across lines) and line annotations (//@ ...)
// count. A plain comment that mentions `assume` does not. No parsing, no OpenJML.

// Block annotation: opens with slash-star-at, closes with at-star-slash. Group 1 is the body.
const JML_BLOCK = /\/\*@([\s\S]*?)@\*\//g;

// Line annotation: opens with slash-slash-at. Group 1 is the rest of the line.
const JML_LINE = /\/\/@(.*)/g;

// `assume` as a whole word. `assumed` and `assume_x` do not match.
const ASSUME_WORD = /\bassume\b/;

/**
 * True when the content has a JML `assume` inside a block or line annotation.
 * Pure and never throws: non-string input is treated as having no annotation.
 */
export function findJmlAssume(content: string): boolean {
  if (typeof content !== "string") {
    return false;
  }

  for (const match of content.matchAll(JML_BLOCK)) {
    if (ASSUME_WORD.test(match[1] ?? "")) {
      return true;
    }
  }

  for (const match of content.matchAll(JML_LINE)) {
    if (ASSUME_WORD.test(match[1] ?? "")) {
      return true;
    }
  }

  return false;
}

/**
 * True only when `filePath` ends in `.java` (case-insensitive) and the content
 * has a JML `assume`. Pure and never throws.
 */
export function rejectsJmlAssume(filePath: string, content: string): boolean {
  if (typeof filePath !== "string") {
    return false;
  }

  return filePath.toLowerCase().endsWith(".java") && findJmlAssume(content);
}
