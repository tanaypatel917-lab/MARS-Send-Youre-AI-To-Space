import { contextBridge, ipcRenderer } from "electron";
import { IDE_CHANNEL, IDE_EDIT_CHANNEL, type IdeApi } from "../shared/ide";
import {
  BRIDGE_CHANNEL,
  BRIDGE_GLOBAL,
  BRIDGE_METHODS,
  type ShellBridge,
} from "../shared/methods";
import {
  PATCH_HANDOFF_CHANNEL,
  type PatchHandoffApi,
} from "../shared/patch-handoff";
import {
  TEAM_CHAT_CHANNEL,
  TEAM_CHAT_GLOBAL,
  TEAM_CHAT_METHODS,
  type TeamChatBridgeApi,
} from "../shared/team-chat";
import { createAssistantPreloadApi } from "./assistant";

export type Invoke = (channel: string, payload: unknown) => Promise<unknown>;

// Native menu accelerators do not reach DOM keydown. Route only these two
// fixed editing intents; other inputs retain the browser's native history.
ipcRenderer.on(IDE_EDIT_CHANNEL, (_event, action: unknown) => {
  if (action !== "undo" && action !== "redo") return;
  const active = document.activeElement;
  if (active?.getAttribute("data-focus-key") === "ide-editor") {
    active.dispatchEvent(
      new CustomEvent("mars-ide-edit", { bubbles: true, detail: action }),
    );
  } else document.execCommand(action);
});

export function createPreloadApi(invoke: Invoke): ShellBridge {
  const methods = Object.fromEntries(
    BRIDGE_METHODS.map((method) => [
      method,
      (params: unknown) => invoke(BRIDGE_CHANNEL, { method, params }),
    ]),
  );
  return Object.freeze(methods) as ShellBridge;
}

export function createTeamChatPreloadApi(invoke: Invoke): TeamChatBridgeApi {
  const methods = Object.fromEntries(
    TEAM_CHAT_METHODS.map((method) => [
      method,
      (params: unknown) => invoke(TEAM_CHAT_CHANNEL, { method, params }),
    ]),
  );
  return Object.freeze(methods) as TeamChatBridgeApi;
}

if (typeof contextBridge?.exposeInMainWorld === "function") {
  const invoke: Invoke = (channel, payload) =>
    ipcRenderer.invoke(channel, payload);
  contextBridge.exposeInMainWorld(BRIDGE_GLOBAL, createPreloadApi(invoke));
  contextBridge.exposeInMainWorld(
    "marsAssistant",
    createAssistantPreloadApi(ipcRenderer),
  );
  contextBridge.exposeInMainWorld(
    TEAM_CHAT_GLOBAL,
    createTeamChatPreloadApi(invoke),
  );
  contextBridge.exposeInMainWorld(
    "marsPatchHandoff",
    Object.freeze({
      save: (params: Parameters<PatchHandoffApi["save"]>[0]) =>
        invoke(PATCH_HANDOFF_CHANNEL, params),
    }),
  );
  contextBridge.exposeInMainWorld(
    "marsIde",
    Object.freeze({
      call: (request) => invoke(IDE_CHANNEL, request),
    } satisfies {
      call: (request: Parameters<IdeApi["call"]>[0]) => Promise<unknown>;
    }),
  );
}
