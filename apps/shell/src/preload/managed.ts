import "./preload";
import { contextBridge, ipcRenderer } from "electron";
import {
  type DesktopExtensions,
  EXTENSION_CHANNEL,
  EXTENSIONS_CHANGED,
} from "../runtime/extension-catalog";
import {
  HELP_REPLAY,
  HELP_SAMPLE,
  INTRO_CLAIM,
  INTRO_SEEN,
  type WelcomeApi,
} from "../shared/welcome";

function subscribe(channel: string, callback: () => void) {
  const notify = () => callback();
  ipcRenderer.on(channel, notify);
  return () => {
    ipcRenderer.removeListener(channel, notify);
  };
}

contextBridge.exposeInMainWorld(
  "marsWelcome",
  Object.freeze({
    claim: () => ipcRenderer.invoke(INTRO_CLAIM),
    finish: () => ipcRenderer.invoke(INTRO_SEEN),
    onReplay: (run) => subscribe(HELP_REPLAY, run),
    onSample: (open) => subscribe(HELP_SAMPLE, open),
  } satisfies WelcomeApi),
);

contextBridge.exposeInMainWorld(
  "marsExtensions",
  Object.freeze({
    onChanged: (refresh: () => void) => {
      const notify = () => refresh();
      ipcRenderer.on(EXTENSIONS_CHANGED, notify);
      return () => {
        ipcRenderer.removeListener(EXTENSIONS_CHANGED, notify);
      };
    },
    list: () => ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "list" }),
    install: (id: string) =>
      ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "install", id }),
    remove: (id: string) =>
      ipcRenderer.invoke(EXTENSION_CHANNEL, { action: "remove", id }),
  } satisfies DesktopExtensions),
);
