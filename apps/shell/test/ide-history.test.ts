import { expect, test } from "bun:test";
import { IdeHistory } from "../src/renderer/ide-history";

test("undo/redo survives save boundaries, groups adjacent typing and branches after undo", () => {
  const history = new IdeHistory("original\n");
  history.record("original\n ", 1000);
  history.record("original\n t", 1100);
  history.record("original\n te", 1200);
  history.boundary();
  expect(history.apply()).toEqual({ text: "original\n", caret: 9 });
  expect(history.apply(true)?.text).toBe("original\n te");
  history.record("original\n test", 1300);
  expect(history.apply()?.text).toBe("original\n te");
  history.record("replacement\n", 1400);
  expect(history.apply(true)).toBeUndefined();
  expect(history.apply()?.text).toBe("original\n te");
  expect(history.apply()?.text).toBe("original\n");
});

test("replacements and deletions restore exact text, including non-ASCII input", () => {
  const history = new IdeHistory("const name = '世界';\n");
  history.record("const name = 'MARS';\n");
  history.boundary();
  history.record("const name = '';\n");
  expect(history.apply()?.text).toBe("const name = 'MARS';\n");
  expect(history.apply()?.text).toBe("const name = '世界';\n");
  expect(history.apply(true)?.text).toBe("const name = 'MARS';\n");
});
