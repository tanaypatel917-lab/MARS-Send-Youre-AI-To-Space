import { expect, test } from "bun:test";
import { createQuitGuard } from "../src/main/quit-guard";

test("cancelled renderer unload leaves project connections live; shutdown follows accepted close", async () => {
  let destroyed = false,
    closeRequests = 0,
    shutdowns = 0,
    quits = 0,
    prevented = 0,
    closing = false;
  const guard = createQuitGuard({
    window: () => ({
      isDestroyed: () => destroyed,
      close: () => {
        closeRequests++;
      },
    }),
    onShutdown: () => {
      closing = true;
    },
    shutdown: async () => {
      shutdowns++;
    },
    quit: () => {
      quits++;
    },
  });
  const event = {
    preventDefault: () => {
      prevented++;
    },
  };
  guard(event); // renderer refuses because it cannot safely retain drafts
  expect(closeRequests).toBe(1);
  expect(shutdowns).toBe(0);
  expect(closing).toBe(false);
  guard(event); // still save-capable; another Quit can be retried
  expect(closeRequests).toBe(2);
  expect(shutdowns).toBe(0);
  destroyed = true;
  guard(event);
  guard(event);
  await Bun.sleep(1);
  expect(shutdowns).toBe(1);
  expect(quits).toBe(1);
  expect(closing).toBe(true);
  expect(prevented).toBe(4);
});
