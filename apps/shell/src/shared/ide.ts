export const IDE_CHANNEL = "mars-shell:ide";
export const IDE_EDIT_CHANNEL = "mars-shell:ide-edit";
export const IDE_MAX_FILE_BYTES = 512 * 1024;
export const IDE_MAX_OUTPUT_BYTES = 128 * 1024;

export type IdeEntry = { path: string; name: string; directory: boolean };
export type IdeFile = { path: string; text: string; hash: string };
export type IdeMatch = { path: string; line: number; text: string };
export type IdeChange = { path: string; status: string };
export type IdeWorkspace = { id: string; label: string };
export type IdeRequest =
  | { action: "workspace" }
  | { action: "list"; workspace: string; path: string }
  | { action: "read"; workspace: string; path: string }
  | {
      action: "save";
      workspace: string;
      path: string;
      text: string;
      hash: string;
    }
  | { action: "find"; workspace: string; query: string; contents: boolean }
  | { action: "changes"; workspace: string }
  | { action: "diff"; workspace: string; path: string }
  | { action: "run"; workspace: string; command: string }
  | { action: "stop"; workspace: string }
  | { action: "copy"; workspace: string; text: string };

export type IdeResult =
  | { ok: false; error: string }
  | { ok: true; kind: "workspace"; workspace: IdeWorkspace }
  | { ok: true; kind: "list"; entries: IdeEntry[]; capped: boolean }
  | { ok: true; kind: "file"; file: IdeFile }
  | { ok: true; kind: "find"; matches: IdeMatch[]; capped: boolean }
  | {
      ok: true;
      kind: "changes";
      branch: string;
      changes: IdeChange[];
      capped?: boolean;
    }
  | { ok: true; kind: "diff"; text: string }
  | {
      ok: true;
      kind: "run";
      output: string;
      exitCode: number | null;
      stopped: boolean;
    }
  | { ok: true; kind: "done" };

export type IdeApi = { call(request: IdeRequest): Promise<IdeResult> };
