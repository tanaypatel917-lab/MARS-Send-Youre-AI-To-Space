import { mountWelcomeIntro } from "../../src/renderer/welcome-intro";
import type { WelcomeApi } from "../../src/shared/welcome";

function check(ok: unknown, message: string) {
  if (!ok) throw new Error(message);
}
const next = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function run() {
  const input = document.querySelector("textarea")!;
  const heading = document.querySelector("h1");
  const button = document.querySelector<HTMLButtonElement>(".task")!;
  const mark = document.querySelector<HTMLElement>("[data-welcome-mark]")!;
  let clicks = 0;
  button.onclick = () => clicks++;
  let now = performance.now(),
    tick = 0;
  // Virtual frame time lets tests target a precise shot without depending on a real GPU.
  Object.defineProperty(performance, "now", { value: () => now });
  const motion = Object.assign(new EventTarget(), { matches: false });
  Object.defineProperty(window, "matchMedia", { value: () => motion });
  let focused = true;
  Object.defineProperty(document, "hasFocus", { value: () => focused });
  const setup = (eligible = true, ready = true) => {
    let finished = 0,
      disposed = 0,
      replay = () => {};
    const api: WelcomeApi = {
      claim: async () => eligible,
      finish: async () => {
        finished++;
      },
      onReplay(fn) {
        replay = fn;
        return () => {};
      },
      onSample: () => () => {},
    };
    const intro = mountWelcomeIntro(
      api,
      document,
      () => {},
      () => ({
        draw: () => {
          tick++;
          return ready;
        },
        dispose: () => {
          disposed++;
        },
      }),
    );
    return {
      ...intro,
      finished: () => finished,
      disposed: () => disposed,
      replay: () => replay(),
    };
  };
  const canvas = () => document.querySelector("canvas");
  const firstFrame = async () => {
    await Promise.resolve();
    await next();
    await next();
    await next();
  };
  for (const fraction of [0.25, 0.5, 0.9]) {
    for (const action of [
      "pointer",
      "Escape",
      "Tab",
      "focus",
      "input",
      "wheel",
    ]) {
      input.blur();
      const s = setup();
      s.inspect("welcome");
      await firstFrame();
      check(mark.hasAttribute("data-intro-frame"), "missing usable frame");
      const bounds = input.getBoundingClientRect(),
        draft = input.value;
      now += 1800 * fraction;
      const e =
        action === "pointer"
          ? new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
          : action === "wheel"
            ? new WheelEvent("wheel", { bubbles: true, cancelable: true })
            : new KeyboardEvent("keydown", {
                key: action === "input" ? "x" : action,
                bubbles: true,
                cancelable: true,
              });
      if (action === "focus") input.focus();
      else
        check(
          (action === "pointer" ? button : input).dispatchEvent(e),
          "input was consumed",
        );
      if (action === "pointer") {
        const before = clicks;
        button.click();
        check(clicks === before + 1, "lost click");
      }
      if (action === "focus")
        check(input === document.activeElement, "stolen focus");
      check(
        !canvas() && s.finished() === 1 && s.disposed() === 1,
        "interaction did not dispose",
      );
      check(
        input.value === draft && input.getBoundingClientRect().y === bounds.y,
        "draft or layout changed",
      );
      s.dispose();
    }
  }
  let s = setup();
  s.inspect("welcome");
  await firstFrame();
  const skip = document.querySelector<HTMLButtonElement>(".intro-skip")!;
  skip.focus();
  skip.click();
  check(document.activeElement === heading, "skip did not return focus");
  s.dispose();
  s = setup();
  s.inspect("welcome");
  await firstFrame();
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  check(!canvas() && s.finished() === 1, "midflight reduced motion");
  s.dispose();
  s = setup();
  s.inspect("welcome");
  await firstFrame();
  check(
    !canvas() && s.finished() === 1 && !s.disposed(),
    "static on initial reduced motion",
  );
  s.dispose();
  motion.matches = false;
  focused = false;
  s = setup();
  s.inspect("welcome");
  await firstFrame();
  check(!canvas() && !s.finished(), "played while unfocused");
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await firstFrame();
  window.dispatchEvent(new Event("blur"));
  check(s.finished() === 1 && !canvas(), "blur did not dispose");
  s.dispose();
  s = setup();
  s.inspect("other");
  s.inspect("welcome");
  await firstFrame();
  check(!canvas() && !s.finished(), "played on return from restored route");
  s.dispose();
  s = setup(true, false);
  s.inspect("welcome");
  await firstFrame();
  now += 201;
  await next();
  check(
    !canvas() && s.finished() === 1 && s.disposed() === 1,
    "slow frame did not fall back",
  );
  s.dispose();
  s = setup();
  s.inspect("welcome");
  await firstFrame();
  now += 1800;
  await next();
  const draws = tick;
  await next();
  check(
    !canvas() && s.finished() === 1 && tick === draws,
    "timeline did not stop",
  );
  s.dispose();
  s = setup(false);
  s.inspect("welcome");
  await firstFrame();
  check(!canvas(), "returned profile played");
  const beforeReplay = button.getBoundingClientRect().toJSON();
  s.replay();
  await firstFrame();
  check(
    canvas() && document.querySelector(".intro-preview"),
    "replay unavailable",
  );
  check(
    document.querySelector(".intro-preview")!.getBoundingClientRect().bottom <=
      button.getBoundingClientRect().top,
    "replay obscures workspace controls",
  );
  check(
    JSON.stringify(beforeReplay) ===
      JSON.stringify(button.getBoundingClientRect().toJSON()),
    "replay moved a workspace click target",
  );
  now += 1800;
  await next();
  check(!canvas() && !s.finished(), "replay changed profile");
  const brand = document.querySelector<HTMLElement>(".desktop-brand")!;
  brand.style.transform = "translateY(-200%)";
  s.replay();
  await firstFrame();
  check(
    document.querySelector(".sidebar-footer .intro-preview"),
    "replay invisible when sidebar brand is scrolled away",
  );
  brand.style.transform = "";
  s.dispose();
  s = setup(false, false);
  s.inspect("welcome");
  await firstFrame();
  s.replay();
  await firstFrame();
  const slowCanvas = canvas()!;
  now += 201;
  await next();
  slowCanvas.dispatchEvent(new Event("webglcontextlost"));
  s.inspect("welcome");
  check(
    !canvas() &&
      document.querySelector(".intro-preview") &&
      s.disposed() === 1 &&
      !s.finished(),
    "static replay closed or recreated its canvas after context disposal",
  );
  s.dispose();
}
run().then(
  () => {
    document.title = "PASS";
  },
  (err) => {
    document.title = "FAIL: " + err.message;
  },
);
