import { describe, expect, it } from "vitest";
import { parseEgressEnv } from "../../src/egress/main";

describe("parseEgressEnv", () => {
  it("defaults the port to 8080 and returns the upstream unchanged", () => {
    expect(parseEgressEnv({ FACTORY_OLLAMA_BASE: "http://127.0.0.1:11434" })).toEqual({
      upstream: "http://127.0.0.1:11434",
      port: 8080,
    });
  });

  it("takes an explicit port", () => {
    expect(parseEgressEnv({ FACTORY_OLLAMA_BASE: "http://ollama:11434", FACTORY_EGRESS_PORT: "9090" })).toEqual({
      upstream: "http://ollama:11434",
      port: 9090,
    });
  });

  it("throws when the upstream is missing or blank", () => {
    expect(() => parseEgressEnv({})).toThrow(/FACTORY_OLLAMA_BASE/);
    expect(() => parseEgressEnv({ FACTORY_OLLAMA_BASE: "  " })).toThrow(/FACTORY_OLLAMA_BASE/);
  });

  it.each(["0", "65536", "-1", "abc", "80.5", ""])("rejects FACTORY_EGRESS_PORT %j", (port) => {
    expect(() => parseEgressEnv({ FACTORY_OLLAMA_BASE: "http://ollama:11434", FACTORY_EGRESS_PORT: port })).toThrow(
      /FACTORY_EGRESS_PORT/,
    );
  });
});
