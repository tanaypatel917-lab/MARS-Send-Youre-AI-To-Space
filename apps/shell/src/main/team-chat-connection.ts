import { checkServerUrl } from "../../../vscode/src/endpoint";
import { HttpRpcTransport } from "../../../vscode/src/rpc";
import { TeamClient } from "../../../vscode/src/teamChat/client";
import { RpcTeamService } from "../../../vscode/src/teamChat/service";
import { createTeamChatBridge } from "./team-chat-bridge";

export function createDesktopTeamChat(
  env: NodeJS.ProcessEnv = process.env,
  workspaceRoots?: () => readonly string[],
) {
  const url = env.MARS_DESKTOP_TEAM_URL;
  const token = env.MARS_DESKTOP_TEAM_TOKEN;
  if (!url || !token?.trim())
    return createTeamChatBridge({ disconnected: true });
  const endpoint = checkServerUrl(
    url,
    env.MARS_DESKTOP_TEAM_ALLOW_REMOTE === "1",
  );
  if (!endpoint.ok) return createTeamChatBridge({ disconnected: true });
  const service = new RpcTeamService(
    new TeamClient(
      new HttpRpcTransport({
        rpcUrl: endpoint.rpcUrl,
        getToken: async () => token,
        maxResponseBytes: 8 * 1024 * 1024,
      }),
    ),
    workspaceRoots ? { workspaceRoots } : undefined,
  );
  return createTeamChatBridge({
    service,
    searchCode: ({ query, repo_id }) =>
      service.searchWorkspacePaths(query, repo_id),
  });
}
