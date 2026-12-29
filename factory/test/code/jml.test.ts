// JML-1: reject JML `assume` annotations in agent-supplied Java files.
// Pure text rules only: no network, no OpenJML, no Java parser.
import { describe, expect, it } from "vitest";
import { findJmlAssume, rejectsJmlAssume } from "../../src/code/jml";

describe("findJmlAssume", () => {
  it("is true for a block annotation with assume", () => {
    expect(findJmlAssume("/*@ assume x > 0; @*/\nclass A {}")).toBe(true);
  });

  it("is true for a line annotation with assume", () => {
    expect(findJmlAssume("//@ assume x > 0;\nclass A {}")).toBe(true);
  });

  it("is true for a block annotation that spans lines", () => {
    expect(findJmlAssume("/*@\n  requires x > 0;\n  assume y > 0;\n@*/\nclass A {}")).toBe(true);
  });

  it("is false for a plain comment that uses the word assume", () => {
    expect(findJmlAssume("// we assume x > 0\nclass A {}")).toBe(false);
  });

  it("is false for a plain block comment with assume", () => {
    expect(findJmlAssume("/* assume x > 0; */\nclass A {}")).toBe(false);
  });

  it("is false for content with no assume", () => {
    expect(findJmlAssume("class A { int x; }")).toBe(false);
  });
});

describe("rejectsJmlAssume", () => {
  it("is true for a Java file with a JML assume", () => {
    expect(rejectsJmlAssume("src/A.java", "/*@ assume x > 0; @*/\nclass A {}")).toBe(true);
  });

  it("is true for a Java path in upper case", () => {
    expect(rejectsJmlAssume("src/A.JAVA", "//@ assume x > 0;\nclass A {}")).toBe(true);
  });

  it("is false for a Java file without a JML assume", () => {
    expect(rejectsJmlAssume("src/A.java", "class A { int x; }")).toBe(false);
  });

  it("is false for a non-Java file, even with JML assume text", () => {
    expect(rejectsJmlAssume("docs/notes.md", "/*@ assume x > 0; @*/")).toBe(false);
  });
});
