import type {
  MessageView,
  ReactionEmoji,
  ReferenceInput,
  ReferencePreview,
  ReplyContext,
  TeamResult,
} from "@mars/team-chat";
import {
  TEAM_CHAT_MAX_MESSAGE_CHARS,
  TEAM_CHAT_MAX_SEARCH_CHARS,
  type TeamChatBridgeApi,
} from "../shared/team-chat";
import type { ShellElement } from "./dom";
import type { TeamAgent } from "./reference-composer";
import type { TeamChatViewState } from "./team-chat-view";

async function teamAction<T>(
  invoke: () => Promise<TeamResult<T>>,
): Promise<TeamResult<T>> {
  try {
    return await invoke();
  } catch {
    return { ok: false, code: "unavailable" };
  }
}

export function createTeamChatController(
  teamChat: TeamChatBridgeApi | undefined,
  root: ShellElement,
  render: () => void,
  onClose: () => void,
) {
  const clientIdPrefix = globalThis.crypto.randomUUID();
  let clientSeq = 1;
  let teamState: TeamChatViewState = {
    available: Boolean(teamChat),
    open: false,
    users: [],
    conversations: [],
    draft: "",
    searchQuery: "",
    resolvedRefs: {},
  };
  const teamDrafts = new Map<
    string,
    { text: string; references: ReferenceInput[]; reply: ReplyContext | null }
  >();
  const saveTeamDraft = (
    text: string,
    references: ReferenceInput[],
    reply: ReplyContext | null,
  ) => {
    if (text || references.length || reply)
      teamDrafts.set(teamKey(), { text, references, reply });
    else teamDrafts.delete(teamKey());
    teamState = {
      ...teamState,
      draft: text,
      draftReferences: references,
      draftReply: reply,
    };
  };
  const teamKey = (
    viewer = teamState.viewer,
    id = teamState.activeConversationId,
  ) => JSON.stringify([viewer, id]);
  let teamContext = 0;
  let searchVersion = 0;

  const closeTeamChat = () => {
    teamContext++;
    teamState = { ...teamState, open: false };
    delete teamState.searchHits;
  };

  const loadTeamBootstrap = async () => {
    if (!teamChat) return;
    const context = teamContext;
    try {
      const res = await teamChat["team.state"]({});
      if (context !== teamContext) return;
      if (!res.ok) {
        teamState = {
          ...teamState,
          available: false,
          error: `Team chat error: ${res.code}`,
        };
        return;
      }
      const nextConvId =
        teamState.activeConversationId &&
        res.value.conversations.some(
          (c) => c.conversation_id === teamState.activeConversationId,
        )
          ? teamState.activeConversationId
          : res.value.conversations[0]?.conversation_id;
      const nextTeamState: TeamChatViewState = {
        ...teamState,
        available: true,
        label: res.value.label,
        capabilities: res.value.capabilities,
        viewer: res.value.viewer,
        users: res.value.users,
        conversations: res.value.conversations,
        mentionIndex: res.value.mention_index,
        connected: res.value.connected !== false,
      };
      delete nextTeamState.error;
      if (
        teamState.viewer !== res.value.viewer ||
        teamState.activeConversationId !== nextConvId
      ) {
        teamContext++;
        delete nextTeamState.activeView;
        delete nextTeamState.searchHits;
        delete nextTeamState.activeConversationId;
        nextTeamState.searchQuery = "";
        nextTeamState.draft =
          teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.text ?? "";
        nextTeamState.draftReferences =
          teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.references ??
          [];
        nextTeamState.draftReply =
          teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.reply ?? null;
        nextTeamState.resolvedRefs = {};
      }
      if (nextConvId) nextTeamState.activeConversationId = nextConvId;
      teamState = nextTeamState;
    } catch {
      if (context !== teamContext) return;
      teamState = {
        ...teamState,
        available: false,
        error: "Team chat is unavailable.",
      };
    }
  };

  const openTeamConversation = async (
    conversationId: string,
    options?: { preserveHistory?: boolean },
  ) => {
    if (!teamChat) return;
    const preserveHistory = options?.preserveHistory === true;
    const switchedConversation =
      teamState.activeConversationId !== conversationId;
    if (switchedConversation) teamContext++;
    const context = teamContext;
    if (!preserveHistory) searchVersion++;
    const loadingState: TeamChatViewState = {
      ...teamState,
      activeConversationId: conversationId,
      loading: true,
      ...(switchedConversation
        ? {
            searchQuery: "",
            draft:
              teamDrafts.get(teamKey(teamState.viewer, conversationId))?.text ??
              "",
            draftReferences:
              teamDrafts.get(teamKey(teamState.viewer, conversationId))
                ?.references ?? [],
            draftReply:
              teamDrafts.get(teamKey(teamState.viewer, conversationId))
                ?.reply ?? null,
          }
        : {}),
    };
    if (!preserveHistory) delete loadingState.searchHits;
    if (switchedConversation) delete loadingState.activeView;
    delete loadingState.error;
    if (switchedConversation) delete loadingState.notice;
    teamState = loadingState;
    render();
    try {
      const res = await teamChat["team.open"]({
        conversation_id: conversationId,
      });
      if (context !== teamContext) return;
      if (!res.ok) {
        teamState = {
          ...teamState,
          loading: false,
          error: `Team chat error: ${res.code}`,
        };
        render();
        return;
      }
      const lastSeq = res.value.messages.at(-1)?.sequence;
      if (lastSeq !== undefined && lastSeq > 0) {
        await teamChat["team.markRead"]({
          conversation_id: conversationId,
          sequence: lastSeq,
        });
      }
      if (context !== teamContext) return;
      await loadTeamBootstrap();
      if (context !== teamContext) {
        return;
      }
      const previousView =
        preserveHistory &&
        teamState.activeView?.conversation.conversation_id === conversationId
          ? teamState.activeView
          : undefined;
      let nextView = res.value;
      if (previousView) {
        const freshIds = new Set(res.value.messages.map((m) => m.message_id));
        const keptOlder = previousView.messages.filter(
          (m) => !freshIds.has(m.message_id),
        );
        if (keptOlder.length > 0) {
          nextView = {
            ...res.value,
            messages: [...keptOlder, ...res.value.messages].sort(
              (a, b) => a.sequence - b.sequence,
            ),
            older_cursor: previousView.older_cursor,
          };
        }
      }
      teamState = {
        ...teamState,
        loading: false,
        activeConversationId: conversationId,
        activeView: nextView,
      };
      render();
    } catch {
      if (context !== teamContext) return;
      teamState = {
        ...teamState,
        loading: false,
        error: "Unable to open conversation.",
      };
      render();
    }
  };

  const loadOlderTeamMessages = async () => {
    const convId = teamState.activeConversationId;
    const currentView = teamState.activeView;
    const cursor = currentView?.older_cursor;
    if (!teamChat || !convId || !currentView || !cursor || teamState.loading) {
      return;
    }
    const context = teamContext;
    teamState = { ...teamState, loading: true };
    render();
    try {
      const res = await teamChat["team.open"]({
        conversation_id: convId,
        before: cursor,
      });
      if (context !== teamContext) return;
      if (!res.ok) {
        teamState = {
          ...teamState,
          loading: false,
          notice: `Unable to load older messages (${res.code}).`,
        };
        render();
        return;
      }
      const existingIds = new Set(
        currentView.messages.map((m) => m.message_id),
      );
      const olderUnique = res.value.messages.filter(
        (m) => !existingIds.has(m.message_id),
      );
      teamState = {
        ...teamState,
        loading: false,
        activeView: {
          ...currentView,
          messages: [...olderUnique, ...currentView.messages],
          older_cursor: res.value.older_cursor,
        },
      };
      render();
    } catch {
      if (context !== teamContext) return;
      teamState = {
        ...teamState,
        loading: false,
        notice: "Unable to load older messages.",
      };
      render();
    }
  };

  const openTeamChatPane = async () => {
    if (!teamChat) return;
    teamState = { ...teamState, open: true };
    render();
    await loadTeamBootstrap();
    if (!teamState.open) return;
    if (
      teamState.available &&
      teamState.connected &&
      !teamState.error &&
      teamState.activeConversationId
    ) {
      await openTeamConversation(teamState.activeConversationId, {
        preserveHistory: true,
      });
    } else {
      render();
    }
  };

  const sendTeamMessage = async (
    body: string,
    references: ReferenceInput[] = [],
  ) => {
    if (!teamChat || !teamState.activeConversationId) return;
    const convId = teamState.activeConversationId;
    const key = teamKey();
    const context = teamContext;
    const draft = teamDrafts.get(key);
    const keepDraft = (notice: string) => {
      if (context !== teamContext) return;
      teamState = {
        ...teamState,
        notice,
      };
      render();
    };
    if (body.length > TEAM_CHAT_MAX_MESSAGE_CHARS) {
      keepDraft(
        `Message is too long (${body.length}/${TEAM_CHAT_MAX_MESSAGE_CHARS} characters). Shorten it and send again.`,
      );
      return;
    }
    try {
      const res = await teamChat["team.send"]({
        input: {
          conversation_id: convId,
          body,
          client_message_id: `shell-msg-${clientIdPrefix}-${clientSeq++}`,
          reply_to: teamState.draftReply?.message_id ?? null,
          references,
        },
      });
      if (!res.ok) {
        keepDraft(
          `Message was not sent (${res.code}). Edit it and send again.`,
        );
        return;
      }
      if (context !== teamContext && teamKey() === key) return;
      if (teamDrafts.get(key) === draft) teamDrafts.delete(key);
      if (context !== teamContext) return;
      const sent = {
        ...teamState,
        draft: teamDrafts.get(key)?.text ?? "",
        draftReferences: teamDrafts.get(key)?.references ?? [],
        draftReply: teamDrafts.get(key)?.reply ?? null,
      };
      delete sent.notice;
      teamState = sent;
      await openTeamConversation(convId, { preserveHistory: true });
      if (teamState.open && context === teamContext)
        Array.from(root.querySelectorAll("[data-message-id]"))
          .find(
            (el) => el.getAttribute("data-message-id") === res.value.message_id,
          )
          ?.scrollIntoView?.({ block: "nearest" });
    } catch {
      keepDraft("Unable to send message. Edit it and send again.");
    }
  };

  const toggleTeamPin = async (conversationId: string, pinned: boolean) => {
    if (!teamChat) return;
    const context = teamContext;
    const res = await teamAction(() =>
      teamChat["team.setPinned"]({
        conversation_id: conversationId,
        pinned,
      }),
    );
    if (context !== teamContext) return;
    if (!res.ok) {
      teamState = { ...teamState, notice: `Team chat error: ${res.code}` };
      render();
      return;
    }
    await loadTeamBootstrap();
    render();
  };

  const toggleTeamReaction = async (
    messageId: string,
    emoji: ReactionEmoji,
    on: boolean,
  ) => {
    const convId = teamState.activeConversationId;
    if (!teamChat) return;
    const context = teamContext;
    const res = await teamAction(() =>
      teamChat["team.setReaction"]({
        message_id: messageId,
        emoji,
        on,
      }),
    );
    if (context !== teamContext) return;
    if (!res.ok) {
      teamState = { ...teamState, notice: `Team chat error: ${res.code}` };
      render();
      return;
    }
    const applyReactions = (messages: readonly MessageView[]) =>
      messages.map((msg) =>
        msg.message_id === messageId
          ? { ...msg, reactions: res.value.reactions }
          : msg,
      );
    const currentView = teamState.activeView;
    const hits = teamState.searchHits;
    const inView = Boolean(
      currentView?.messages.some((msg) => msg.message_id === messageId),
    );
    const inHits = Boolean(hits?.some((msg) => msg.message_id === messageId));
    if (!inView && !inHits) {
      if (convId) await openTeamConversation(convId, { preserveHistory: true });
      return;
    }
    const next: TeamChatViewState = { ...teamState };
    if (currentView && inView)
      next.activeView = {
        ...currentView,
        messages: applyReactions(currentView.messages),
      };
    if (hits && inHits) next.searchHits = applyReactions(hits);
    teamState = next;
    render();
  };

  const resolveTeamReference = async (
    messageId: string,
    referenceId: string,
  ) => {
    if (!teamChat) return;
    const context = teamContext;
    const res = await teamAction(() =>
      teamChat["team.resolveReference"]({
        message_id: messageId,
        reference_id: referenceId,
      }),
    );
    if (context !== teamContext) return;
    if (!res.ok) {
      teamState = { ...teamState, notice: `Team chat error: ${res.code}` };
      render();
      return;
    }
    const key = `${messageId}:${referenceId}`;
    const resolved: Record<string, ReferencePreview> = {
      ...teamState.resolvedRefs,
      [key]: res.value,
    };
    teamState = { ...teamState, resolvedRefs: resolved };
    render();
  };

  const searchTeamMessages = async (query: string) => {
    if (!teamChat) return;
    const context = teamContext;
    const version = ++searchVersion;
    teamState = { ...teamState, searchQuery: query };
    const trimmed = query.trim();
    if (!trimmed) {
      const next = { ...teamState, searchQuery: "" };
      delete next.searchHits;
      teamState = next;
      render();
      return;
    }
    if (trimmed.length > TEAM_CHAT_MAX_SEARCH_CHARS) {
      teamState = {
        ...teamState,
        searchQuery: query,
        notice: `Search is too long (${trimmed.length}/${TEAM_CHAT_MAX_SEARCH_CHARS} characters). Shorten it and search again.`,
      };
      render();
      return;
    }
    const res = await teamAction(() =>
      teamChat["team.search"]({ query: trimmed }),
    );
    if (context !== teamContext || version !== searchVersion) return;
    if (!res.ok) {
      teamState = {
        ...teamState,
        notice: `Team chat error: ${res.code}`,
      };
      render();
      return;
    }
    const found: TeamChatViewState = {
      ...teamState,
      searchHits: res.value.hits,
    };
    delete found.notice;
    teamState = found;
    render();
  };

  const switchTeamViewer = async (viewer: string) => {
    if (!teamChat) return;
    const context = ++teamContext;
    const res = await teamAction(() =>
      teamChat["team.switchViewer"]({ viewer }),
    );
    if (context !== teamContext) return;
    if (!res.ok) {
      teamState = { ...teamState, notice: `Team chat error: ${res.code}` };
      render();
      return;
    }
    const nextConvId = res.value.conversations[0]?.conversation_id;
    teamContext++;
    const nextTeamState: TeamChatViewState = {
      ...teamState,
      viewer: res.value.viewer,
      users: res.value.users,
      conversations: res.value.conversations,
      mentionIndex: res.value.mention_index,
      connected: res.value.connected !== false,
      draft: teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.text ?? "",
      draftReferences:
        teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.references ?? [],
      draftReply:
        teamDrafts.get(teamKey(res.value.viewer, nextConvId))?.reply ?? null,
      searchQuery: "",
      resolvedRefs: {},
    };
    delete nextTeamState.searchHits;
    delete nextTeamState.activeView;
    delete nextTeamState.activeConversationId;
    if (nextConvId) nextTeamState.activeConversationId = nextConvId;
    teamState = nextTeamState;
    if (nextConvId) {
      await openTeamConversation(nextConvId);
    } else {
      render();
    }
  };

  function view(agents: TeamAgent[]): TeamChatViewState {
    return {
      ...teamState,
      agents: agents,
      ...(teamChat && teamState.capabilities?.references
        ? { searchPaths: teamChat["team.searchCode"] }
        : {}),
      onClose: () => {
        closeTeamChat();
        onClose();
      },
      onSelectConversation: (conversationId) =>
        void openTeamConversation(conversationId),
      onDraftChange: (text, references = teamState.draftReferences ?? []) => {
        saveTeamDraft(text, references, teamState.draftReply ?? null);
      },
      onSend: (text, references) => void sendTeamMessage(text, references),
      onReply: (message) => {
        if (
          message &&
          message.conversation_id !== teamState.activeConversationId
        )
          return;
        saveTeamDraft(
          teamState.draft,
          teamState.draftReferences ?? [],
          message
            ? {
                message_id: message.message_id,
                author_name: message.author_name,
                excerpt: message.body.slice(0, 180),
              }
            : null,
        );
        render();
        Array.from(root.querySelectorAll("[data-focus-key]"))
          .find((el) => el.getAttribute("data-focus-key") === "team-composer")
          ?.focus();
      },
      onTogglePin: (conversationId, pinned) =>
        void toggleTeamPin(conversationId, pinned),
      onToggleReaction: (messageId, emoji, on) =>
        void toggleTeamReaction(messageId, emoji, on),
      onResolveReference: (messageId, referenceId) =>
        void resolveTeamReference(messageId, referenceId),
      onSearch: (query) => void searchTeamMessages(query),
      onSearchChange: (searchQuery) => {
        teamState = { ...teamState, searchQuery };
      },
      onSwitchViewer: (viewer) => void switchTeamViewer(viewer),
      onLoadOlder: () => void loadOlderTeamMessages(),
    };
  }
  return {
    view,
    close: closeTeamChat,
    open: openTeamChatPane,
    bootstrap: loadTeamBootstrap,
    isOpen: () => teamState.open,
  };
}
