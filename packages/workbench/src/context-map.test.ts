import { expect, test } from "bun:test";
import { redact } from "@mars/research-worker";
import { redactMemoryForDisplay } from "./context-map";

test("quoted secret examples are redacted without corrupting the memory graph snapshot", () => {
  const token = `sk-${"x".repeat(32)}`;
  const entries = [
    {
      entry_id: "m1",
      fact: `Never use token "${token}"`,
      source_event_ids: ["e1"],
    },
    {
      entry_id: "m2",
      fact: "Keep this other memory",
      source_event_ids: ["e2"],
    },
  ];
  const output = redactMemoryForDisplay(JSON.stringify(entries), (value) =>
    redact(value, []),
  );
  expect(output).not.toBeNull();
  expect(output).not.toContain(token);
  expect(JSON.parse(output ?? "null")).toEqual([
    { ...entries[0], fact: 'Never use token "[redacted]"' },
    entries[1],
  ]);
});

test("private paths are redacted within structured values and malformed snapshots fail closed", () => {
  const output = redactMemoryForDisplay(
    JSON.stringify([{ fact: 'Use "C:\\private\\repo" only locally' }]),
    (value) => redact(value, ["C:\\private\\repo"]),
  );
  expect(JSON.parse(output ?? "null")).toEqual([
    { fact: 'Use "[redacted]" only locally' },
  ]);
  expect(redactMemoryForDisplay("not json", (value) => value)).toBeNull();
  expect(redactMemoryForDisplay("", (value) => value)).toBe("");
});

test("a token assignment inside quoted prose cannot hide unrelated memories", () => {
  const entries = [
    { entry_id: "m1", fact: 'Never send "token=example-token"' },
    { entry_id: "m2", fact: "Keep this unrelated memory" },
  ];
  const source = JSON.stringify(entries);
  expect(() => JSON.parse(redact(source, []))).toThrow();
  const output = redactMemoryForDisplay(source, (value) => redact(value, []));
  expect(JSON.parse(output ?? "null")).toEqual([
    { entry_id: "m1", fact: 'Never send "[redacted]"' },
    entries[1],
  ]);
});
