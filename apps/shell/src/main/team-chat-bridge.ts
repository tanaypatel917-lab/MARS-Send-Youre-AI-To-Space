import {
  FixtureTeamService,
  fail,
  ReactionEmojiSchema,
  SendMessageInputSchema,
  type TeamResult,
  type TeamService,
} from "@mars/team-chat";
import { z } from "zod";
import {
  isTeamChatMethod,
  TEAM_CHAT_CODE_REPO_ID_PATTERN,
  TEAM_CHAT_MAX_CODE_QUERY_CHARS,
  TEAM_CHAT_MAX_CODE_REPO_ID_CHARS,
  type TeamChatBootstrapState,
  type TeamChatBridgeApi,
  type TeamChatMethod,
} from "../shared/team-chat";

const idString = z.string().min(1).max(256);

const TeamChatParamSchemas = {
  "team.state": z.object({}).strict(),
  "team.open": z
    .object({
      conversation_id: idString,
      before: z.string().min(1).max(256).nullable().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  "team.send": z
    .object({
      input: SendMessageInputSchema,
    })
    .strict(),
  "team.markRead": z
    .object({
      conversation_id: idString,
      sequence: z.number().int().min(0),
    })
    .strict(),
  "team.setPinned": z
    .object({
      conversation_id: idString,
      pinned: z.boolean(),
    })
    .strict(),
  "team.setReaction": z
    .object({
      message_id: idString,
      emoji: ReactionEmojiSchema,
      on: z.boolean(),
    })
    .strict(),
  "team.resolveReference": z
    .object({
      message_id: idString,
      reference_id: idString,
    })
    .strict(),
  "team.search": z
    .object({
      query: z.string().max(512),
      conversation_id: idString.nullable().optional(),
    })
    .strict(),
  "team.searchCode": z
    .object({
      query: z.string().trim().min(1).max(TEAM_CHAT_MAX_CODE_QUERY_CHARS),
      repo_id: z
        .string()
        .max(TEAM_CHAT_MAX_CODE_REPO_ID_CHARS)
        .regex(TEAM_CHAT_CODE_REPO_ID_PATTERN)
        .optional(),
    })
    .strict(),
  "team.switchViewer": z
    .object({
      viewer: idString,
    })
    .strict(),
} satisfies Record<TeamChatMethod, z.ZodTypeAny>;

export interface TeamChatBridge {
  call(method: unknown, params: unknown): Promise<TeamResult<unknown>>;
}

export interface TeamChatBridgeOptions {
  service?: TeamService;
  viewer?: string;
  /** Desktop startup must not silently substitute the sample team's activity. */
  disconnected?: boolean;
  searchCode?: TeamChatBridgeApi["team.searchCode"];
}

export function createTeamChatBridge(
  options: TeamChatBridgeOptions = {},
): TeamChatBridge {
  if (options.disconnected) {
    return {
      async call(method, params): Promise<TeamResult<unknown>> {
        if (!isTeamChatMethod(method)) return fail("forbidden");
        if (!TeamChatParamSchemas[method].safeParse(params ?? {}).success)
          return fail("invalid");
        if (method !== "team.state") return fail("unavailable");
        return {
          ok: true,
          value: {
            label: "SERVICE",
            connected: false,
            viewer: "",
            users: [],
            conversations: [],
            mention_index: { repos: [] },
            capabilities: {
              reactions: false,
              search: false,
              realtime: false,
              references: false,
            },
          } satisfies TeamChatBootstrapState,
        };
      },
    };
  }
  const service: TeamService = options.service ?? new FixtureTeamService();
  const label = service.label;
  const initialUsers = service.users();
  let viewer =
    service.currentUser?.() ??
    options.viewer ??
    initialUsers[0]?.user_id ??
    "user-maya";
  const currentViewer = () =>
    service.currentUser ? service.currentUser() : viewer;

  const bootstrap = async (): Promise<TeamResult<TeamChatBootstrapState>> => {
    const listed = await service.listConversations(currentViewer() ?? "");
    if (!listed.ok) return listed;
    const authenticatedViewer = currentViewer();
    if (!authenticatedViewer) return fail("unauthorized");
    return {
      ok: true,
      value: {
        label,
        connected: true,
        capabilities: { ...service.capabilities, realtime: false },
        viewer: authenticatedViewer,
        users: service.users(),
        conversations: listed.value,
        mention_index: service.mentionIndex(authenticatedViewer),
      },
    };
  };

  return {
    async call(method, params): Promise<TeamResult<unknown>> {
      if (!isTeamChatMethod(method)) return fail("forbidden");

      const parsed = TeamChatParamSchemas[method].safeParse(params ?? {});
      if (!parsed.success) return fail("invalid");

      try {
        if (method === "team.state") return await bootstrap();
        if (service.disabled?.()) return fail("unavailable");
        const activeViewer = currentViewer();
        if (!activeViewer) return fail("unauthorized");
        switch (method) {
          case "team.open": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.open"]
            >;
            const openOpts: { before?: string | null; limit?: number } = {};
            if (p.before !== undefined) openOpts.before = p.before;
            if (p.limit !== undefined) openOpts.limit = p.limit;
            return await service.openConversation(
              activeViewer,
              p.conversation_id,
              openOpts,
            );
          }
          case "team.send": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.send"]
            >;
            return await service.sendMessage(activeViewer, p.input);
          }
          case "team.markRead": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.markRead"]
            >;
            return await service.markRead(
              activeViewer,
              p.conversation_id,
              p.sequence,
            );
          }
          case "team.setPinned": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.setPinned"]
            >;
            return await service.setPinned(
              activeViewer,
              p.conversation_id,
              p.pinned,
            );
          }
          case "team.setReaction": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.setReaction"]
            >;
            return await service.setReaction(
              activeViewer,
              p.message_id,
              p.emoji,
              p.on,
            );
          }
          case "team.resolveReference": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.resolveReference"]
            >;
            return await service.resolveReference(
              activeViewer,
              p.message_id,
              p.reference_id,
            );
          }
          case "team.search": {
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.search"]
            >;
            return await service.searchMessages(
              activeViewer,
              p.query,
              p.conversation_id,
            );
          }
          case "team.searchCode": {
            const input = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.searchCode"]
            >;
            return options.searchCode
              ? await options.searchCode(input)
              : { ok: true, value: [] };
          }
          case "team.switchViewer": {
            if (service.currentUser !== undefined) return fail("forbidden");
            const p = parsed.data as z.infer<
              (typeof TeamChatParamSchemas)["team.switchViewer"]
            >;
            const validUser = service
              .users()
              .some((user) => user.user_id === p.viewer);
            if (!validUser) return fail("not_found");
            viewer = p.viewer;
            return await bootstrap();
          }
        }
      } catch {
        return fail("unavailable");
      }
    },
  };
}
