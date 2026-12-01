import type { WelcomeApi } from "../shared/welcome";
import { createIntroScene, type IntroScene } from "./intro-scene";

export type WelcomePhase = "loading" | "welcome" | "static" | "other";
const FRAME_BUDGET = 200,
  DURATION = 1800;
const inputEvents = [
  "pointerdown",
  "keydown",
  "focusin",
  "wheel",
  "scroll",
  "input",
] as const;

export function mountWelcomeIntro(
  api: WelcomeApi,
  doc: Document,
  sample: () => void,
  makeScene = createIntroScene,
) {
  const win = doc.defaultView ?? window;
  const motion = win.matchMedia("(prefers-reduced-motion: reduce)");
  const life = new AbortController();
  let phase: WelcomePhase = "loading",
    claimed = false,
    decided = false,
    viewedAt: number | undefined;
  let active: { preview: boolean; attach(): void; stop(): void } | undefined;
  let interacted = false;
  const visible = () => doc.visibilityState === "visible" && doc.hasFocus();
  const slot = () => doc.querySelector<HTMLElement>("[data-welcome-mark]");
  function play(preview: boolean) {
    active?.stop();
    let host = slot();
    let popup: HTMLElement | undefined;
    const previousFocus = doc.activeElement;
    if (preview) {
      popup = doc.createElement("aside");
      popup.className = "intro-preview";
      popup.setAttribute("aria-label", "Intro preview");
      host = doc.createElement("div");
      host.className = "intro-slot";
      host.setAttribute("aria-hidden", "true");
      const mark = doc.createElement("div");
      mark.className = "orbit-mark";
      host.append(mark);
      popup.append(host);
    }
    const started = preview
      ? performance.now()
      : (viewedAt ?? performance.now());
    let raf = 0,
      timer = 0,
      scene: IntroScene | undefined,
      done = false,
      staticPreview = false,
      painted = false;
    let dock: Animation | undefined;
    const events = new AbortController();
    const canvas = doc.createElement("canvas");
    canvas.className = "intro-planet";
    canvas.setAttribute("aria-hidden", "true");
    const skip = doc.createElement("button");
    skip.type = "button";
    skip.className = "intro-skip";
    skip.textContent = "Skip intro";
    const cleanup = () => {
      if (done) return;
      done = true;
      events.abort();
      win.cancelAnimationFrame(raf);
      win.clearTimeout(timer);
      dock?.cancel();
      const restore = doc.activeElement === skip;
      const heading = doc.getElementById("welcome-heading");
      host?.removeAttribute("data-intro-frame");
      host?.removeAttribute("data-intro-dock");
      host?.removeAttribute("data-intro-active");
      canvas.remove();
      skip.remove();
      popup?.remove();
      scene?.dispose();
      active = undefined;
      if (restore) {
        const target =
          preview && previousFocus instanceof HTMLElement
            ? previousFocus
            : heading;
        target?.focus({ preventScroll: true });
      }
      if (!preview) void api.finish().catch(() => {});
    };
    const attach = () => {
      if (popup) {
        const brand = doc.querySelector(".brand-row, .desktop-brand");
        const bounds = brand?.getBoundingClientRect();
        const sidebar = brand?.closest(".sidebar")?.getBoundingClientRect();
        const anchor =
          bounds &&
          bounds.height > 0 &&
          bounds.top >= Math.max(0, sidebar?.top ?? 0) &&
          bounds.bottom <=
            Math.min(win.innerHeight, sidebar?.bottom ?? win.innerHeight)
            ? brand
            : doc.querySelector(".status-bar, .sidebar-footer, .topbar");
        if (!anchor) {
          cleanup();
          return;
        }
        if (popup.parentElement !== anchor) anchor.append(popup);
      }
      const next = popup ? host : slot();
      if (!next) {
        cleanup();
        return;
      }
      host = next;
      next.setAttribute("data-intro-active", "");
      if (painted) next.setAttribute("data-intro-frame", "");
      if (!staticPreview && canvas.parentElement !== next) next.append(canvas);
      const corner =
        popup ??
        next
          .closest(".assistant-main, .main-pane")
          ?.querySelector(".workspace-toolbar, .topbar");
      if (corner && skip.parentElement !== corner) corner.append(skip);
    };
    const still =
      motion.matches ||
      !host ||
      !visible() ||
      (!preview &&
        (interacted ||
          phase === "static" ||
          performance.now() - started >= FRAME_BUDGET));
    if (still && !popup) {
      cleanup();
      return;
    }
    active = { preview, attach, stop: cleanup };
    attach();
    if (done) return;
    const on = (e: Event) => {
      if (
        e.target === skip &&
        (e.type === "pointerdown" ||
          e.type === "focusin" ||
          (e.type === "keydown" &&
            ["Enter", " "].includes((e as KeyboardEvent).key)))
      )
        return;
      cleanup();
    };
    for (const type of inputEvents)
      win.addEventListener(type, on, {
        capture: true,
        passive: true,
        signal: events.signal,
      });
    for (const type of ["blur", "pagehide"])
      win.addEventListener(type, cleanup, { signal: events.signal });
    doc.addEventListener("visibilitychange", cleanup, {
      signal: events.signal,
    });
    motion.addEventListener("change", cleanup, { signal: events.signal });
    skip.addEventListener(
      "click",
      () => {
        cleanup();
        if (!popup)
          doc.getElementById("welcome-heading")?.focus({ preventScroll: true });
      },
      { signal: events.signal },
    );
    timer = win.setTimeout(
      cleanup,
      Math.max(0, started + DURATION - performance.now()),
    );
    const fallback = () => {
      if (!popup) {
        cleanup();
        return;
      }
      staticPreview = true;
      painted = false;
      canvas.removeEventListener("webglcontextlost", fallback);
      win.cancelAnimationFrame(raf);
      dock?.cancel();
      scene?.dispose();
      scene = undefined;
      canvas.remove();
      host?.removeAttribute("data-intro-frame");
      host?.removeAttribute("data-intro-dock");
      skip.textContent = "Close preview";
    };
    if (still) {
      fallback();
      return;
    }
    canvas.addEventListener("webglcontextlost", fallback, {
      signal: events.signal,
    });
    const frame = () => {
      const t = performance.now() - started;
      if (t >= DURATION || !visible()) {
        cleanup();
        return;
      }
      if (!painted && t >= FRAME_BUDGET) {
        fallback();
        return;
      }
      try {
        scene ??= makeScene(canvas);
        if (!scene) {
          fallback();
          return;
        }
        const ready = scene.draw(t / 1000);
        if (t >= 1400) host?.setAttribute("data-intro-dock", "");
        if (!painted && performance.now() - started >= FRAME_BUDGET) {
          fallback();
          return;
        }
        if (ready && !painted) {
          painted = true;
          host?.setAttribute("data-intro-frame", "");
          // Start at the current wall-clock position, including any missed frames.
          const timing = { duration: DURATION, fill: "both" as const };
          dock = canvas.animate(
            [
              { transform: "scale(1)", opacity: 1, offset: 0 },
              {
                transform: "scale(1)",
                opacity: 1,
                offset: 1.4 / 1.8,
                easing: "cubic-bezier(.625,.05,0,1)",
              },
              { transform: "scale(.32)", opacity: 0, offset: 1 },
            ],
            timing,
          );
          dock.currentTime = performance.now() - started;
        }
        raf = win.requestAnimationFrame(frame);
      } catch {
        fallback();
      }
    };
    // Give copy and controls a paint before allocating GPU resources.
    raf = win.requestAnimationFrame(() => {
      raf = win.requestAnimationFrame(frame);
    });
  }
  function consider() {
    if (decided || !visible() || !slot()) return;
    viewedAt ??= performance.now();
    if (!claimed || phase === "loading") return;
    decided = true;
    play(false);
  }
  function inspect(next: WelcomePhase) {
    phase = next;
    if (phase === "other") {
      decided = true;
      if (!active?.preview) active?.stop();
    }
    if (active) active.attach();
    else consider();
  }
  const noteInput = () => {
    if (!decided && visible()) interacted = true;
  };
  for (const type of inputEvents)
    win.addEventListener(type, noteInput, {
      capture: true,
      passive: true,
      signal: life.signal,
    });
  doc.addEventListener("visibilitychange", consider, { signal: life.signal });
  win.addEventListener("focus", consider, { signal: life.signal });
  void api
    .claim()
    .then((eligible) => {
      if (life.signal.aborted) return;
      claimed = eligible;
      if (!eligible) decided = true;
      consider();
    })
    .catch(() => {
      decided = true;
    });
  const offReplay = api.onReplay(() => play(true)),
    offSample = api.onSample(sample);
  return {
    inspect,
    dispose() {
      active?.stop();
      life.abort();
      offReplay();
      offSample();
    },
  };
}
