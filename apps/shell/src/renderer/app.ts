import type { AssistantApi } from "../shared/assistant";
import type { ShellBridge } from "../shared/methods";
import type { PatchHandoffApi } from "../shared/patch-handoff";
import type { TeamChatBridgeApi } from "../shared/team-chat";
import type { WelcomeApi } from "../shared/welcome";
import { createController } from "./controller";
import type { ShellDocument } from "./dom";
import type { ExtensionsApi } from "./extensions-view";
import { mountWelcomeIntro } from "./welcome-intro";

type ShellGlobal = {
  marsWorkbench?: ShellBridge;
  marsTeamChat?: TeamChatBridgeApi;
  marsAssistant?: AssistantApi;
  marsExtensions?: ExtensionsApi;
  marsWelcome?: WelcomeApi;
  marsPatchHandoff?: PatchHandoffApi;
  document?: ShellDocument;
  addEventListener(
    type: "pagehide",
    listener: () => void,
    options: { once: boolean },
  ): void;
};

export function startShell(shell: ShellGlobal) {
  const root = shell.document?.getElementById("app");
  if (!shell.marsWorkbench || !shell.document || !root) return;
  let intro: ReturnType<typeof mountWelcomeIntro> | undefined;
  const controller = createController(
    shell.marsWorkbench,
    shell.document,
    root,
    shell.marsTeamChat,
    shell.marsAssistant,
    shell.marsExtensions,
    (tick, delay) => {
      const timer = setTimeout(tick, delay);
      return () => clearTimeout(timer);
    },
    shell.marsPatchHandoff,
    (phase) => intro?.inspect(phase),
  );
  if (shell.marsWelcome)
    intro = mountWelcomeIntro(
      shell.marsWelcome,
      document,
      controller.openSample,
    );
  const dispose = () => {
    intro?.dispose();
    controller.dispose();
  };
  shell.addEventListener("pagehide", dispose, { once: true });
  shell.marsAssistant?.onWorkbenchChanged?.(() => void controller.load());
  void controller.load();
  return { dispose, settled: controller.settled };
}

startShell(globalThis as unknown as ShellGlobal);
