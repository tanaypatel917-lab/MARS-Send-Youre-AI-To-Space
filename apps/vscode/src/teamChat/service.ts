import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { ReferenceChip } from "@mars/contracts";
import {
  type AgentPreviewView,
  type AgentRequestView,
  type ConversationPage,
  type ConversationSummary,
  decodeCursor,
  type EvidenceSharePreviewView,
  type EvidenceShareView,
  encodeCursor,
  excerpt,
  fail,
  MAX_SEARCH_HITS,
  type MentionIndex,
  type MentionRepo,
  type MessageView,
  type PathSearchMatch,
  type ReactionEmoji,
  type ReactionView,
  type ReferencePreview,
  type ReferenceView,
  type SearchResult,
  type SendMessageInput,
  type SendResult,
  succeed,
  type TaskLinkDraftView,
  type TaskLinkRecordView,
  type TaskLinkView,
  type TeamCapabilities,
  type TeamErrorCode,
  type TeamResult,
  type TeamService,
  type UserView,
} from "@mars/team-chat";
import { isRpcError, type RpcError } from "../rpc";
import type { TeamClient } from "./client";
import {
  type ConversationListItem,
  type ConversationView,
  MAX_SEARCH_QUERY_CHARS,
  MIN_SEARCH_QUERY_CHARS,
  type ReactionSummary,
  type SearchHit,
  type MessageView as ServiceMessage,
} from "./protocol";

const DEFAULT_PAGE = 20;
const MAX_PAGE = 200;
/** Messages kept per conversation in the host cache; older pages are re-fetched on demand. */
const MAX_CACHED_PER_CONVERSATION = 1000;
const WORKSPACE_GIT_TTL = 2_000;

type WorkspaceCheckout = {
  sha: string | null;
  origin: string | null;
};

async function readGit(dir: string, args: string[]): Promise<string | null> {
  try {
    return await new Promise<string | null>((resolve) => {
      execFile(
        "git",
        args,
        { cwd: dir, encoding: "utf8", timeout: 1000 },
        (error, stdout) => resolve(error ? null : stdout.trim()),
      );
    });
  } catch {
    return null;
  }
}

/**
 * Maps transport failures to the fixed `TeamErrorCode` vocabulary. Only the
 * kind/code is inspected; server text never reaches the view.
 */
export function teamErrorCode(error: unknown): TeamErrorCode {
  if (!isRpcError(error)) return "unavailable";
  const rpc = error as RpcError;
  switch (rpc.kind) {
    case "no-token":
    case "unauthorized":
      return "unauthorized";
    case "forbidden":
      return "forbidden";
    case "not-found":
      return "not_found";
    case "conflict":
      return "conflict";
    case "server":
      return rpc.code === "invalid_request" || rpc.code === "too_large"
        ? "invalid"
        : "unavailable";
    default:
      return "unavailable";
  }
}

/**
 * `TeamService` over the authenticated `@mars/team` RPC. Runs in the extension
 * host; the `viewer` parameter is ignored in favour of the server-derived
 * `user_id`. Conversation views and messages are cached so delivery events
 * (metadata only) can be turned into targeted `messages.history` reads, and
 * a `not_found`/`forbidden` answer for a known conversation purges its cache.
 *
 * Reference ids on a service message render as restricted chips: there is no
 * reference resolution method yet, so the adapter fails closed.
 */
export class RpcTeamService implements TeamService {
  readonly label = "SERVICE" as const;
  private serverCapabilities: TeamCapabilities = {
    reactions: false,
    search: false,
    realtime: false,
  };
  /** Latest view per conversation; list items also carry the server's counters. */
  private readonly views = new Map<
    string,
    ConversationView &
      Partial<Pick<ConversationListItem, "unread_count" | "last_message_at">>
  >();
  private readonly messages = new Map<string, Map<number, ServiceMessage>>();
  /** Reaction summaries by message id (from history items or `reactions.set`). */
  private readonly reactions = new Map<string, ReactionSummary[]>();
  /** Repositories the viewer may read (from `repos.list`), keyed by `repo_id`. */
  private readonly repos = new Map<
    string,
    { repo_id: string; label: string; revision: number }
  >();
  /** Most recently observed pinned commit SHA per `repo_id`. */
  private readonly repoCommits = new Map<string, string>();
  private readonly workspaceGit = new Map<
    string,
    {
      checkout: WorkspaceCheckout | null;
      expires: number;
      pending?: Promise<void>;
    }
  >();
  /** Last `team.describe.enabled === false` seen (PR 7 kill switch); re-read on every `unavailable` failure. */
  private hostDisabled = false;
  constructor(
    private readonly client: TeamClient,
    private readonly options: {
      workspaceRoots?: readonly string[] | (() => readonly string[]);
      onWorkspaceGitChanged?: () => void;
      readGit?: typeof readGit;
      now?: () => number;
    } = {},
  ) {}

  disabled(): boolean {
    return this.hostDisabled;
  }

  get capabilities(): TeamCapabilities {
    return { ...this.serverCapabilities };
  }

  /** The authenticated user id, once `team.describe` has answered. */
  get userId(): string | undefined {
    return this.client.identity?.user_id;
  }

  currentUser(): string | undefined {
    return this.userId;
  }

  /** Whether the server advertises `POST /v1/stream`. */
  get streamSupported(): boolean {
    return this.client.identity?.capabilities.stream ?? false;
  }

  /** Drops every cached record (token cleared or source changed). */
  forgetAll(): void {
    this.views.clear();
    this.messages.clear();
    this.reactions.clear();
    this.repos.clear();
    this.repoCommits.clear();
    this.workspaceGit.clear();
    this.client.forget();
  }

  forgetMessage(conversationId: string, sequence: number): void {
    const cached = this.messages.get(conversationId);
    const message = cached?.get(sequence);
    if (!cached || !message) return;
    cached.delete(sequence);
    this.reactions.delete(message.message_id);
  }

  /** Drops one conversation's cache after the server denied access to it. */
  forgetConversation(conversationId: string): void {
    this.views.delete(conversationId);
    const cached = this.messages.get(conversationId);
    if (cached)
      for (const m of cached.values()) this.reactions.delete(m.message_id);
    this.messages.delete(conversationId);
  }

  private async identity(): Promise<string> {
    const known = this.client.identity;
    if (known) return known.user_id;
    const described = await this.client.describe();
    this.hostDisabled = described.enabled === false;
    this.serverCapabilities = {
      reactions: described.capabilities.reactions,
      search: described.capabilities.search,
      realtime: true,
      ...(described.capabilities.references ? { references: true } : {}),
      ...(described.capabilities.agent ? { agent: true } : {}),
      ...(described.capabilities.links ? { links: true } : {}),
      ...(described.capabilities.shares ? { shares: true } : {}),
    };
    return described.user_id;
  }

  private async guard<T>(
    conversationId: string | null,
    work: () => Promise<T>,
  ): Promise<TeamResult<T>> {
    try {
      return succeed(await work());
    } catch (error) {
      const code = teamErrorCode(error);
      if (conversationId && (code === "not_found" || code === "forbidden"))
        this.forgetConversation(conversationId);
      if (code === "unauthorized") this.client.forget();
      if (code === "unavailable") await this.refreshDisabled();
      return fail(code);
    }
  }

  /** Only `team.describe` answers while the host switch is off; an outage leaves the flag as it was. */
  private async refreshDisabled(): Promise<void> {
    try {
      const described = await this.client.describe();
      this.hostDisabled = described.enabled === false;
    } catch {
      // Unreachable server: not a kill switch.
    }
  }

  // ---------------------------------------------------------------- cache

  private remember(message: ServiceMessage): void {
    let cached = this.messages.get(message.conversation_id);
    if (!cached) {
      cached = new Map();
      this.messages.set(message.conversation_id, cached);
    }
    cached.set(message.seq, message);
    if (message.reactions)
      this.reactions.set(message.message_id, message.reactions);
    if (cached.size > MAX_CACHED_PER_CONVERSATION) {
      const seqs = [...cached.keys()].sort((a, b) => a - b);
      for (const seq of seqs.slice(
        0,
        cached.size - MAX_CACHED_PER_CONVERSATION,
      ))
        cached.delete(seq);
    }
  }

  private cachedSorted(conversationId: string): ServiceMessage[] {
    const cached = this.messages.get(conversationId);
    if (!cached) return [];
    return [...cached.values()].sort((a, b) => a.seq - b.seq);
  }

  private findMessage(messageId: string): ServiceMessage | undefined {
    for (const cached of this.messages.values())
      for (const m of cached.values()) if (m.message_id === messageId) return m;
    return undefined;
  }

  // ---------------------------------------------------------------- views

  private summary(
    view: ConversationView &
      Partial<Pick<ConversationListItem, "unread_count" | "last_message_at">>,
    me: string,
  ): ConversationSummary {
    const { conversation, participant, members } = view;
    const floor = Math.max(participant.read_seq, participant.joined_seq);
    const cached = this.cachedSorted(conversation.conversation_id);
    const after = cached.filter((m) => m.seq > floor);
    // `conversations.list` carries the server's counter (excludes the
    // viewer's own posts); `conversations.open` does not, so after an open
    // count cached messages by others when the cache covers the unread span,
    // else fall back to the sequence distance.
    const covered =
      after.length === conversation.last_seq - floor &&
      conversation.last_seq >= floor;
    const unread =
      view.unread_count ??
      (covered
        ? after.filter((m) => m.author_id !== me).length
        : Math.max(0, conversation.last_seq - floor));
    const firstUnread = unread > 0 ? firstUnreadSeq(after, floor, me) : null;
    const others = members
      .filter((m) => m.state === "active" && m.user_id !== me)
      .map((m) => m.user_id);
    const title =
      conversation.kind === "group"
        ? (conversation.title ?? "Group")
        : (others[0] ?? "Direct message");
    const last = cached.at(-1);
    return {
      conversation_id: conversation.conversation_id,
      kind: conversation.kind,
      title,
      member_ids: members
        .filter((m) => m.state === "active")
        .map((m) => m.user_id),
      pinned: participant.pinned,
      read_cursor: participant.read_seq,
      last_sequence: conversation.last_seq,
      unread_count: unread,
      first_unread_sequence: firstUnread,
      last_message:
        last && last.seq > participant.joined_seq
          ? {
              author_id: last.author_id,
              excerpt: last.deleted ? "" : excerpt(last.body),
              created_at: last.created_at,
            }
          : null,
    };
  }

  private reactionViews(messageId: string): ReactionView[] {
    return (this.reactions.get(messageId) ?? [])
      .filter((r) => r.count > 0)
      .map((r) => ({
        emoji: r.emoji as ReactionEmoji,
        count: r.count,
        mine: r.reacted,
      }));
  }

  private messageView(message: ServiceMessage): MessageView {
    // A reply target is only ever shown from the same conversation; a
    // mismatched id from the server never reveals another thread's text.
    const candidate = message.reply_to
      ? this.findMessage(message.reply_to)
      : undefined;
    const replyTarget =
      candidate && candidate.conversation_id === message.conversation_id
        ? candidate
        : undefined;
    // The server sends per-viewer chips (a restricted chip renders with no
    // path, sha or excerpt); a pre-#66 record without chips fails closed.
    const references: ReferenceView[] = (
      message.references ??
      message.reference_ids.map((id: string) => ({
        reference_id: id,
        restricted: true as const,
      }))
    ).map((chip: ReferenceChip) =>
      chip.restricted
        ? { reference_id: chip.reference_id, state: "restricted" }
        : {
            reference_id: chip.reference_id,
            state: "ok",
            kind: chip.line_start === null ? "file" : "range",
            repo_id: chip.repo_id,
            repo_name: chip.repo_id,
            path: chip.path,
            commit_sha: chip.commit_sha,
            short_sha: chip.commit_sha.slice(0, 7),
            line_start: chip.line_start,
            line_end: chip.line_end,
            symbol: null,
          },
    );
    return {
      message_id: message.message_id,
      kind: message.kind,
      ...(message.kind === "result_card" &&
      !message.deleted &&
      message.payload?.message_id === message.message_id &&
      message.payload.requester_id === message.author_id
        ? { payload: message.payload }
        : {}),
      conversation_id: message.conversation_id,
      author_id: message.author_id,
      author_name: message.author_id,
      sequence: message.seq,
      client_message_id: message.client_message_id,
      body: message.deleted ? "" : message.body,
      created_at: message.created_at,
      reply_to: message.reply_to
        ? {
            message_id: message.reply_to,
            author_name: replyTarget?.author_id ?? "Unknown member",
            excerpt: message.reply_restricted
              ? ""
              : (message.reply_excerpt ??
                (replyTarget ? excerpt(replyTarget.body) : "")),
          }
        : null,
      reactions: this.reactionViews(message.message_id),
      references,
    };
  }

  private hitView(hit: SearchHit): MessageView {
    const cached = this.findMessage(hit.message_id);
    if (cached) return this.messageView(cached);
    return {
      message_id: hit.message_id,
      conversation_id: hit.conversation_id,
      author_id: hit.author_id,
      author_name: hit.author_id,
      sequence: hit.seq,
      client_message_id: hit.message_id,
      body: `${hit.cut_before ? "…" : ""}${hit.excerpt}${hit.cut_after ? "…" : ""}`,
      created_at: hit.created_at,
      reply_to: null,
      reactions: this.reactionViews(hit.message_id),
      references: [],
    };
  }

  // ---------------------------------------------------------------- TeamService

  users(): UserView[] {
    const ids = new Set<string>();
    const me = this.client.identity?.user_id;
    if (me) ids.add(me);
    for (const view of this.views.values())
      for (const m of view.members) ids.add(m.user_id);
    return [...ids].sort().map((user_id) => ({
      user_id,
      handle: user_id,
      display_name: user_id,
    }));
  }

  listConversations(): Promise<TeamResult<ConversationSummary[]>> {
    return this.guard(null, async () => {
      const me = await this.identity();
      const views = await this.client.listConversations();
      if (this.serverCapabilities.references) {
        try {
          const repoList = await this.client.listRepos();
          this.repos.clear();
          for (const repo of repoList) {
            this.repos.set(repo.repo_id, {
              repo_id: repo.repo_id,
              label: repo.label,
              revision: repo.revision,
            });
          }
        } catch {
          // Repo listing is best-effort for mention autocomplete.
        }
      }
      const seen = new Set<string>();
      for (const view of views) {
        seen.add(view.conversation.conversation_id);
        this.views.set(view.conversation.conversation_id, view);
      }
      for (const id of [...this.views.keys()])
        if (!seen.has(id)) this.forgetConversation(id);
      for (const view of views) {
        const id = view.conversation.conversation_id;
        const latest = this.cachedSorted(id).at(-1)?.seq ?? -1;
        if (
          view.conversation.last_seq > view.participant.joined_seq &&
          latest < view.conversation.last_seq
        ) {
          // The excerpt needs the latest message; a server without
          // `unread_count` (pre-#64) also needs the unread span cached so the
          // count can skip the viewer's own posts (exact up to one page).
          const floor = Math.max(
            view.participant.read_seq,
            view.participant.joined_seq,
          );
          const page =
            view.unread_count === undefined &&
            view.conversation.last_seq > floor
              ? await this.client.history(id, {
                  after_seq: floor,
                  limit: this.client.pageLimit(),
                })
              : await this.client.history(id, { limit: 1 });
          for (const m of page) this.remember(m);
          // A span longer than one page: the preview still needs the latest.
          if (
            (this.cachedSorted(id).at(-1)?.seq ?? -1) <
            view.conversation.last_seq
          )
            for (const m of await this.client.history(id, { limit: 1 }))
              this.remember(m);
        }
      }
      const summaries = views.map((v) => this.summary(v, me));
      summaries.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const ta = a.last_message?.created_at ?? "";
        const tb = b.last_message?.created_at ?? "";
        if (ta !== tb) return ta < tb ? 1 : -1;
        return a.conversation_id < b.conversation_id ? -1 : 1;
      });
      return summaries;
    });
  }

  historyAfter(
    _viewer: string,
    conversationId: string,
    afterSequence: number,
    maxMessages = MAX_CACHED_PER_CONVERSATION,
  ): Promise<TeamResult<MessageView[]>> {
    return this.guard(conversationId, async () => {
      await this.identity();
      const limit = this.client.pageLimit();
      const maxRead = Math.min(
        MAX_CACHED_PER_CONVERSATION,
        Math.max(0, Math.floor(maxMessages)),
      );
      const messages: ServiceMessage[] = [];
      let after = afterSequence;
      for (;;) {
        const page = await this.client.history(conversationId, {
          after_seq: after,
          limit,
        });
        if (page.length === 0) break;
        for (const message of page) this.remember(message);
        messages.push(...page);
        if (messages.length > maxRead) break;
        const last = page[page.length - 1];
        if (!last || last.seq <= after) break;
        after = last.seq;
      }
      return messages.map((message) => this.messageView(message));
    });
  }

  openConversation(
    _viewer: string,
    conversationId: string,
    options: { before?: string | null; limit?: number } = {},
  ): Promise<TeamResult<ConversationPage>> {
    let before: number | undefined;
    if (options.before) {
      const decoded = decodeCursor(options.before);
      if (decoded === null) return Promise.resolve(fail("invalid"));
      before = decoded;
    }
    const wanted = Math.min(
      MAX_PAGE,
      Math.max(1, Math.floor(options.limit ?? DEFAULT_PAGE)),
    );
    return this.guard(conversationId, async () => {
      const me = await this.identity();
      // The server may accept a smaller page than asked for; size the
      // "older exists" check by what was actually requested.
      const limit = Math.min(wanted, this.client.pageLimit());
      const opened = await this.client.openConversation(conversationId);
      const listed = this.views.get(conversationId);
      const view =
        listed?.unread_count !== undefined &&
        listed.conversation.last_seq === opened.conversation.last_seq &&
        listed.participant.read_seq === opened.participant.read_seq
          ? {
              ...opened,
              unread_count: listed.unread_count,
              last_message_at: listed.last_message_at ?? null,
            }
          : opened;
      this.views.set(conversationId, view);
      // The server may page smaller than asked: keep paging backwards until
      // `wanted` messages are collected (a reload must not drop history the
      // viewer already scrolled through) or the thread is exhausted.
      const floor = view.participant.joined_seq;
      const page: ServiceMessage[] = [];
      let cursor = before;
      let exhausted = false;
      while (page.length < wanted && !exhausted) {
        const chunk = await this.client.history(
          conversationId,
          cursor === undefined
            ? { limit: Math.min(limit, wanted - page.length) }
            : {
                before_seq: cursor,
                limit: Math.min(limit, wanted - page.length),
              },
        );
        for (const m of chunk) this.remember(m);
        page.unshift(...chunk);
        const first = chunk[0];
        // A short page is not exhaustion: the server also cuts pages by bytes.
        // Only an empty page or one that reaches the join point ends the walk.
        if (!first || first.seq <= floor + 1) exhausted = true;
        else cursor = first.seq;
      }
      const visible = page.filter((m) => m.seq > floor);
      const first = visible[0];
      const olderExists =
        first !== undefined && first.seq > floor + 1 && !exhausted;
      return {
        conversation: this.summary(view, me),
        messages: visible.map((m) => this.messageView(m)),
        older_cursor: olderExists && first ? encodeCursor(first.seq) : null,
      };
    });
  }

  sendMessage(
    _viewer: string,
    input: SendMessageInput,
  ): Promise<TeamResult<SendResult>> {
    if (input.body.trim().length === 0)
      return Promise.resolve(fail("empty_message"));
    return this.guard(input.conversation_id, async () => {
      await this.identity();
      const known = this.cachedSorted(input.conversation_id).find(
        (m) => m.client_message_id === input.client_message_id,
      );
      const referenceIds: string[] = [];
      for (const ref of input.references) {
        const created = await this.client.createReference({
          repo_id: ref.repo_id,
          commit_sha: ref.commit_sha,
          path: ref.path,
          ...(ref.line_start !== null ? { line_start: ref.line_start } : {}),
          ...(ref.line_end !== null ? { line_end: ref.line_end } : {}),
        });
        this.repoCommits.set(ref.repo_id, ref.commit_sha);
        referenceIds.push(created.reference_id);
      }
      const message = await this.client.send({
        conversation_id: input.conversation_id,
        client_message_id: input.client_message_id,
        body: input.body,
        ...(input.reply_to ? { reply_to: input.reply_to } : {}),
        ...(referenceIds.length > 0 ? { reference_ids: referenceIds } : {}),
      });
      this.remember(message);
      return {
        message_id: message.message_id,
        sequence: message.seq,
        duplicate:
          known !== undefined && known.message_id === message.message_id,
      };
    });
  }

  markRead(
    _viewer: string,
    conversationId: string,
    sequence: number,
  ): Promise<TeamResult<{ read_cursor: number }>> {
    return this.guard(conversationId, async () => {
      await this.identity();
      const participant = await this.client.markRead(conversationId, sequence);
      const view = this.views.get(conversationId);
      if (view) this.views.set(conversationId, { ...view, participant });
      return { read_cursor: participant.read_seq };
    });
  }

  setPinned(
    _viewer: string,
    conversationId: string,
    pinned: boolean,
  ): Promise<TeamResult<{ pinned: boolean }>> {
    return this.guard(conversationId, async () => {
      await this.identity();
      const participant = await this.client.pin(conversationId, pinned);
      const view = this.views.get(conversationId);
      if (view) this.views.set(conversationId, { ...view, participant });
      return { pinned: participant.pinned };
    });
  }

  setReaction(
    _viewer: string,
    messageId: string,
    emoji: ReactionEmoji,
    on: boolean,
  ): Promise<TeamResult<{ reactions: ReactionView[] }>> {
    if (!this.serverCapabilities.reactions)
      return Promise.resolve(fail("invalid"));
    return this.guard(
      this.findMessage(messageId)?.conversation_id ?? null,
      async () => {
        await this.identity();
        const state = await this.client.setReaction(messageId, emoji, on);
        const rest = (this.reactions.get(messageId) ?? []).filter(
          (r) => r.emoji !== state.emoji,
        );
        if (state.count > 0)
          rest.push({
            emoji: state.emoji,
            count: state.count,
            reacted: state.reacted,
          });
        this.reactions.set(messageId, rest);
        return { reactions: this.reactionViews(messageId) };
      },
    );
  }

  resolveReference(
    _viewer: string,
    _messageId: string,
    referenceId: string,
  ): Promise<TeamResult<ReferencePreview>> {
    if (!this.serverCapabilities.references) {
      return Promise.resolve(
        succeed({ state: "restricted", reference_id: referenceId }),
      );
    }
    return this.guard(null, async (): Promise<ReferencePreview> => {
      await this.identity();
      const preview = await this.client.resolveReference(referenceId);
      if (preview.state === "restricted") {
        return { state: "restricted", reference_id: referenceId };
      }
      if (preview.state !== "ok") {
        return { state: "unavailable", reference_id: referenceId };
      }
      const repoLabel =
        this.repos.get(preview.repo_id)?.label ?? preview.repo_id;
      this.repoCommits.set(preview.repo_id, preview.commit_sha);
      const startLine = preview.line_start ?? 1;
      const rawLines = preview.text.length > 0 ? preview.text.split("\n") : [];
      const lines = rawLines.map((text, idx) => ({
        number: startLine + idx,
        text,
      }));
      const highlight =
        preview.line_start !== null && preview.line_end !== null
          ? {
              start: preview.line_start,
              end: preview.line_end,
            }
          : null;
      return {
        state: "ok",
        reference_id: preview.reference_id,
        kind: preview.line_start === null ? "file" : "range",
        repo_name: repoLabel,
        path: preview.path,
        commit_sha: preview.commit_sha,
        short_sha: preview.commit_sha.slice(0, 7),
        symbol: null,
        lines,
        highlight,
      };
    });
  }

  searchMessages(
    _viewer: string,
    query: string,
    conversationId?: string | null,
  ): Promise<TeamResult<SearchResult>> {
    const needle = query.trim();
    if (needle.length === 0 || needle.length > MAX_SEARCH_QUERY_CHARS)
      return Promise.resolve(fail("invalid"));
    return this.guard(conversationId ?? null, async () => {
      await this.identity();
      let hits: ServiceMessage[];
      if (this.serverCapabilities.search) {
        if (needle.length < MIN_SEARCH_QUERY_CHARS)
          return { query: needle, hits: [] };
        const response = await this.client.search(
          needle,
          conversationId,
          MAX_SEARCH_HITS,
        );
        return {
          query: needle,
          hits: response.hits
            .filter((h) => this.views.has(h.conversation_id))
            .map((h) => this.hitView(h)),
        };
      }
      {
        // Local fallback over the host cache: only conversations the server
        // already listed for this viewer are cached, so membership holds.
        const lower = needle.toLowerCase();
        hits = [];
        for (const [id, cached] of this.messages)
          if (!conversationId || id === conversationId)
            for (const m of cached.values())
              if (!m.deleted && m.body.toLowerCase().includes(lower))
                hits.push(m);
        hits.sort((a, b) =>
          a.created_at === b.created_at
            ? b.seq - a.seq
            : a.created_at < b.created_at
              ? 1
              : -1,
        );
        hits = hits.slice(0, MAX_SEARCH_HITS);
      }
      return { query: needle, hits: hits.map((m) => this.messageView(m)) };
    });
  }

  private openWorkspaceDirs(): readonly string[] {
    const roots = this.options.workspaceRoots;
    return typeof roots === "function" ? roots() : (roots ?? [process.cwd()]);
  }

  private async refreshWorkspaceGit(
    dirs: readonly string[],
    fresh = false,
  ): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const read = this.options.readGit ?? readGit;
    const active = new Set(dirs);
    for (const dir of this.workspaceGit.keys()) {
      if (!active.has(dir)) this.workspaceGit.delete(dir);
    }
    await Promise.all(
      dirs.map((dir) => {
        let entry = this.workspaceGit.get(dir);
        if (!entry) {
          entry = { checkout: null, expires: 0 };
          this.workspaceGit.set(dir, entry);
        }
        if (entry.pending || (!fresh && entry.expires > now))
          return entry.pending;
        const current = entry;
        current.pending = Promise.resolve()
          .then(async () => {
            const [head, url] = await Promise.all([
              read(dir, ["rev-parse", "HEAD"]),
              read(dir, ["remote", "get-url", "origin"]),
            ]);
            if (this.workspaceGit.get(dir) !== current) return;
            const sha = head && /^[0-9a-f]{40}$/.test(head) ? head : null;
            const origin =
              url
                ?.split(/[/:]/)
                .filter(Boolean)
                .pop()
                ?.replace(/\.git$/i, "")
                .trim()
                .toLowerCase() || null;
            const changed =
              !current.checkout ||
              sha !== current.checkout.sha ||
              origin !== current.checkout.origin;
            current.checkout = { sha, origin };
            current.expires =
              (this.options.now ?? Date.now)() + WORKSPACE_GIT_TTL;
            if (changed) this.options.onWorkspaceGitChanged?.();
          })
          .finally(() => {
            delete current.pending;
          });
        return current.pending;
      }),
    );
  }

  private head(dir: string): string | null {
    return this.workspaceGit.get(dir)?.checkout?.sha ?? null;
  }

  private matchedWorkspaceDir(
    dirs: readonly string[],
    repoId: string,
    label: string,
  ): string | undefined {
    const candidates = new Set(
      [label, repoId].map((v) => v.trim().toLowerCase()),
    );
    return (
      dirs.find(
        (dir) =>
          this.head(dir) &&
          candidates.has(this.workspaceGit.get(dir)?.checkout?.origin ?? ""),
      ) ??
      dirs.find(
        (dir) =>
          this.head(dir) && candidates.has(basename(dir).trim().toLowerCase()),
      )
    );
  }

  private workspaceHeadForRepo(
    dirs: readonly string[],
    repoId: string,
    label: string,
  ): string | null {
    const matched = this.matchedWorkspaceDir(dirs, repoId, label);
    if (matched) return this.head(matched);
    return (
      this.repoCommits.get(repoId) ??
      dirs.map((dir) => this.head(dir)).find(Boolean) ??
      null
    );
  }

  mentionIndex(): MentionIndex {
    const repos: MentionRepo[] = [];
    if (this.serverCapabilities.references) {
      const dirs = this.openWorkspaceDirs();
      void this.refreshWorkspaceGit(dirs);
      const ready = dirs.every((dir) => this.workspaceGit.get(dir)?.checkout);
      for (const repo of ready ? this.repos.values() : []) {
        const commitSha = this.workspaceHeadForRepo(
          dirs,
          repo.repo_id,
          repo.label,
        );
        if (commitSha) {
          repos.push({
            repo_id: repo.repo_id,
            name: repo.label,
            commit_sha: commitSha,
            files: [],
          });
        }
      }
    }
    return {
      repos,
      users: this.users(),
      agent_available: Boolean(this.serverCapabilities.agent),
    };
  }

  searchWorkspacePaths(
    query: string,
    repoId?: string,
  ): Promise<TeamResult<(PathSearchMatch & { repo_name: string })[]>> {
    return this.guard(null, async () => {
      await this.identity();
      if (!this.serverCapabilities.references) return [];
      const [root] = this.openWorkspaceDirs();
      if (!root) return [];
      await this.refreshWorkspaceGit([root], true);
      const checkout = this.workspaceGit.get(root)?.checkout;
      if (!checkout?.sha) return [];
      const commit_sha = checkout.sha;
      const folder = basename(root).trim().toLowerCase();
      const priority = (repo: { repo_id: string; label: string }) => {
        const names = [repo.repo_id, repo.label].map((name) =>
          name.trim().toLowerCase(),
        );
        return checkout.origin && names.includes(checkout.origin)
          ? 0
          : names.includes(folder)
            ? 1
            : 2;
      };
      const candidates = [...this.repos.values()]
        .filter((repo) => !repoId || repo.repo_id === repoId)
        .sort((a, b) => priority(a) - priority(b));
      // Names only order the search. Git confirms the exact commit, including
      // aliases and forks that the message audience may access independently.
      const limit = 8;
      const concurrency = 8;
      const best: (PathSearchMatch & {
        repo_name: string;
        position: number;
      })[] = [];
      for (let offset = 0; offset < candidates.length; offset += concurrency) {
        const results = await Promise.all(
          candidates.slice(offset, offset + concurrency).map(async (repo) => {
            try {
              const result = await this.client.searchPaths({
                repo_id: repo.repo_id,
                commit_sha,
                query,
              });
              return result.state === "ok"
                ? result.matches
                    .slice(0, limit)
                    .map(({ path, rank }, position) => ({
                      repo_id: repo.repo_id,
                      repo_name: repo.label,
                      commit_sha,
                      path,
                      rank,
                      position,
                    }))
                : [];
            } catch (error) {
              const code = teamErrorCode(error);
              const rpc = isRpcError(error) ? (error as RpcError) : undefined;
              // The authorized list can outlive a registration or permission.
              if (
                code === "forbidden" ||
                code === "not_found" ||
                (rpc?.kind === "server" && rpc.code === "unavailable")
              )
                return [];
              throw error;
            }
          }),
        );
        if (
          this.openWorkspaceDirs()[0] !== root ||
          this.head(root) !== commit_sha
        )
          return [];
        best.push(...results.flat());
        best.sort((a, b) => a.rank - b.rank || a.position - b.position);
        best.splice(limit);
        if (
          best.length === limit &&
          best.every((match) => match.rank === 0 && match.position === 0)
        )
          break;
      }
      return best.map(({ position: _position, ...match }) => match);
    });
  }

  searchPaths(
    _viewer: string,
    input: {
      repo_id: string;
      commit_sha: string;
      query: string;
      limit?: number;
    },
  ): Promise<TeamResult<PathSearchMatch[]>> {
    if (!this.serverCapabilities.references)
      return Promise.resolve(succeed([]));
    return this.guard(null, async () => {
      await this.identity();
      const dirs = this.openWorkspaceDirs();
      await this.refreshWorkspaceGit(dirs);
      const repo = this.repos.get(input.repo_id);
      const matched =
        repo && this.matchedWorkspaceDir(dirs, repo.repo_id, repo.label);
      const sha = (matched && this.head(matched)) || input.commit_sha;
      const first = await this.client.searchPaths({
        ...input,
        commit_sha: sha,
      });
      if (first.state === "ok") {
        return first.matches.map((m) => ({
          repo_id: input.repo_id,
          commit_sha: sha,
          path: m.path,
          rank: m.rank,
        }));
      }
      // Only probe other workspace folders when no open folder matched this repo by name or remote
      // (an aliased checkout); never substitute another checkout when a matching checkout is on an
      // unpushed commit.
      if (matched) return [];
      const tried = new Set<string>([sha]);
      for (const dir of dirs) {
        const candidateSha = this.head(dir);
        if (!candidateSha || tried.has(candidateSha)) continue;
        tried.add(candidateSha);
        const fallback = await this.client.searchPaths({
          ...input,
          commit_sha: candidateSha,
        });
        if (fallback.state === "ok") {
          return fallback.matches.map((m) => ({
            repo_id: input.repo_id,
            commit_sha: candidateSha,
            path: m.path,
            rank: m.rank,
          }));
        }
      }
      return [];
    });
  }

  agentPreview(
    _viewer: string,
    input: {
      conversation_id: string;
      message_ids: string[];
      reference_ids: string[];
    },
  ): Promise<TeamResult<AgentPreviewView>> {
    return this.guard(input.conversation_id, async () => {
      await this.identity();
      return await this.client.agentPreview(input);
    });
  }

  agentRequest(
    _viewer: string,
    input: {
      conversation_id: string;
      message_ids: string[];
      reference_ids: string[];
      idempotency_key: string;
      preview_sha256: string;
    },
  ): Promise<TeamResult<AgentRequestView>> {
    return this.guard(input.conversation_id, async () => {
      await this.identity();
      return await this.client.agentRequest(input);
    });
  }

  agentCancel(
    _viewer: string,
    requestId: string,
  ): Promise<TeamResult<AgentRequestView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.agentCancel(requestId);
    });
  }

  agentInspect(
    _viewer: string,
    requestId: string,
  ): Promise<TeamResult<AgentRequestView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.agentInspect(requestId);
    });
  }

  taskLinkDraft(
    _viewer: string,
    input: {
      conversation_id: string;
      message_ids: string[];
      reference_ids: string[];
    },
  ): Promise<TeamResult<TaskLinkDraftView>> {
    return this.guard(input.conversation_id, async () => {
      await this.identity();
      return await this.client.taskLinkDraft(input);
    });
  }

  taskLinkConfirm(
    _viewer: string,
    input: {
      link_id: string;
      workbench: {
        scope: Record<string, unknown>;
        task_id: string;
        request_id: string;
      };
      target: { repo_id?: string; base_revision?: string };
    },
  ): Promise<TeamResult<TaskLinkRecordView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.taskLinkConfirm(input);
    });
  }

  taskLinkCreated(
    _viewer: string,
    input: { link_id: string; task_revision: number },
  ): Promise<TeamResult<TaskLinkRecordView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.taskLinkCreated(input);
    });
  }

  taskLinkInspect(
    _viewer: string,
    linkId: string,
  ): Promise<TeamResult<TaskLinkView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.taskLinkInspect(linkId);
    });
  }

  sharePreview(
    _viewer: string,
    input: {
      link_id: string;
      evidence: Record<string, unknown>;
      run_status: string;
      selection: {
        summary: string;
        include_diff_digest: boolean;
        verify_event_ids: string[];
      };
    },
  ): Promise<TeamResult<EvidenceSharePreviewView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.sharePreview(input);
    });
  }

  shareCreate(
    _viewer: string,
    input: {
      link_id: string;
      evidence: Record<string, unknown>;
      run_status: string;
      selection: {
        summary: string;
        include_diff_digest: boolean;
        verify_event_ids: string[];
      };
      preview_sha256: string;
    },
  ): Promise<TeamResult<EvidenceShareView>> {
    return this.guard(null, async () => {
      await this.identity();
      return await this.client.shareCreate(input);
    });
  }
}

/**
 * First unread sequence the read-cursor gate may trust: walks the cache from
 * `floor + 1` and stops at the first message by someone else, but only while
 * the cache is contiguous — an uncached gap means unseen messages may hide
 * there, so the conservative `floor + 1` is kept.
 */
function firstUnreadSeq(
  after: readonly ServiceMessage[],
  floor: number,
  me: string,
): number {
  let seq = floor + 1;
  for (const message of after) {
    if (message.seq !== seq) return floor + 1;
    if (message.author_id !== me) return seq;
    seq += 1;
  }
  return floor + 1;
}
