# MARS Desktop

The desktop opens a new, light-by-default workspace: a narrow navigation rail,
Bots sidebar, Needs you queue, and session list. Settings, Customizations, Help,
and the local profile live at the bottom of the rail. This is a MARS-branded
rebuild based on Devin's public product reference, not a signed-in or pixel-verified
copy of Devin Next.

## Open and try it

Use Bun 1.4.4 and the repository's locked dependencies.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run --cwd apps/shell native:install
bun run --cwd apps/shell package
```

On Linux, install the generated `apps/shell/dist/installers/*.deb`, then open
**MARS** from the application launcher. On macOS, packaging on a Mac produces a
DMG for that Mac's architecture; open it and drag MARS into Applications.
The packaged app includes its own workbench and a demo project. Use the native
Project menu to open your own project or set up the verification sandbox.

For a browser preview of the **same renderer**, without packaging:

```sh
bun run --cwd apps/shell preview
```

Open port 4173. This preview can create bots, save/search session drafts, edit the
local profile, change themes, and install built-in workspace mods. It cannot run
agents, store model keys, install agent tools, or fabricate AI responses. Those
operations require the installed desktop app and its native bridge.

## Working with the app

- **Bots:** create a reusable name, description, instructions, and color. Bot
  instructions are included in sent requests. Deleting a bot keeps its sessions.
- **Sessions:** save a draft or send a request. Agent sessions use the existing
  task engine; Chat uses the existing assistant bridge. Sending a chat requires
  explicit consent to transmit its message/history to the model provider.
- **Permissions:** Read is selected initially; file edits and command execution
  are off. Choose host checks before starting a session. No checks means no
  verified result. The host enforces permissions, budgets, and verdicts.
- **Session details:** inspect changes and host checks. A completed task is not
  necessarily verified. Verified patches can be saved through the existing
  native patch handoff, which rechecks the candidate and patch digest.
- **Needs you:** model setup plus paused/failed tasks from the live workbench.
- **Mods:** Compact layout, Focus mode, and Midnight are local appearance mods.
  The Tools & skills library uses the existing verified native installer and
  permission dialog; it is not an arbitrary-code marketplace.
- **Settings:** connect/manage the OpenRouter key through the native key window.
  Keys are never written to renderer local storage.

Bots, profile, appearance, installed workspace-mod IDs, and local drafts use
`mars.desktop.v1` in local storage. Workbench task state and assistant chat history
remain host-managed. The new entry point does not import the retired workbench
screen/controller; those modules remain solely to preserve backend regression
coverage during the UI replacement.

**Team Chat.** Launch MARS with `MARS_DESKTOP_TEAM_URL` set to your MARS Team
service's base URL and `MARS_DESKTOP_TEAM_TOKEN` supplied by your launcher or
secret manager. The desktop only accepts loopback by default. To opt in to a
remote service, use HTTPS and set `MARS_DESKTOP_TEAM_ALLOW_REMOTE=1`. Without a
connection there are no conversations or demo messages. The token is used by
the main process only. With an authorized repository and its checkout open in
MARS, use **Mention / quote code** to find a path at the current commit. Add a
suffix such as `source.ts:10-20` to quote only those lines, or prefix the path
with `repo-id::` to choose a specific authorized repository or fork. Long
paths are searched by prefix; select the full path in the results.

**Knowledge.** The graph shows saved session evidence. To enable code graphs
in the bundled workbench, set `MARS_DESKTOP_GRAPHIFY_WRAPPER` to the absolute
path of an operator-installed, OS-sandboxed wrapper for the pinned graphify
CLI. The wrapper is not read from project settings. A code graph appears only
when an approved session has built one for its current workspace revision;
without the wrapper, saved memory can still appear.

**Editor.** Unsaved editor tabs persist per project in the local desktop
profile. The Editor's recovery notice appears after relaunch until the
recovered edits are saved or discarded.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl/⌘ K | Search sessions |
| Ctrl/⌘ N | New session |
| Ctrl/⌘ Enter | Send request |
| Escape | Close a dialog or the profile menu |
