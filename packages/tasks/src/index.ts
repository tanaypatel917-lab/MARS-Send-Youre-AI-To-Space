import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import {
  type ArtifactRef,
  ArtifactRefSchema,
  type CreateSessionFolder,
  CreateSessionFolderSchema,
  canTransition,
  type EventEnvelope,
  EventEnvelopeSchema,
  exceedsUsd,
  isTerminalTaskStatus,
  type RequestContext,
  SCHEMA_VERSION,
  type Scope,
  ScopeSchema,
  type SessionFolder,
  SessionFolderSchema,
  SessionMetadataIdSchema,
  type Task,
  TaskSchema,
  type TaskService,
  type TaskStatus,
  TaskStatusSchema,
  type UpdateSessionFolder,
  UpdateSessionFolderSchema,
  VersionRefSchema,
} from "@mars/contracts";
import {
  sha256,
  canonicalJson as sharedCanonicalJson,
} from "@mars/contracts/canonical";
import {
  isInsideOrEqual,
  resolveForSafety,
} from "@mars/contracts/path-containment";
import { z } from "zod";

export const TASK_STORE_FORMAT_VERSION = 1;

const nonempty = z.string().min(1);

export const RequestContextSchema = z
  .object({
    schema_version: z.literal(SCHEMA_VERSION),
    scope: ScopeSchema,
    request_id: nonempty,
  })
  .strict();

export const ExecutionObservedPayloadSchema = z
  .object({
    upstream: z
      .object({
        runtime: z.literal("oh-my-pi"),
        package_version: nonempty,
        session_id: nonempty,
        entry_ids: z.array(nonempty).min(1),
      })
      .strict(),
    kind: z.string().min(1).max(64),
    summary: z.string().max(2000).optional(),
    artifacts: z.array(ArtifactRefSchema).optional(),
  })
  .strict();

export interface TaskStoreOptions {
  rootDir: string;
  workspaceRoots?: readonly string[];
  hostPrivateRoots?: readonly string[];
  maxArtifactBytes?: number;
}

export interface ArtifactStore {
  put(
    context: RequestContext,
    data: Uint8Array,
    mediaType: string,
  ): Promise<ArtifactRef>;
  get(context: RequestContext, ref: ArtifactRef): Promise<Uint8Array>;
  /** Validate and visit each artifact within a single scoped read snapshot. */
  verifyBatch?(
    context: RequestContext,
    refs: readonly ArtifactRef[],
    verify: (bytes: Uint8Array) => void,
  ): Promise<void>;
}

export interface AppendEventInput {
  event_type: EventEnvelope["event_type"];
  run_id: string;
  producer: string;
  versions: Array<{ component: string; revision: string }>;
  payload: unknown;
  source_event_ids?: string[];
  usage?: EventEnvelope["usage"];
}

export interface TaskPatch
  extends Pick<
    Task,
    "folder_id" | "requested_model_id" | "requested_skill_ids"
  > {
  status?: TaskStatus;
  artifacts?: ArtifactRef[];
  specialist_revision?: string | null;
}

/**
 * Optional fields a resume changes in the same revision step that marks the
 * task running (a resumed specialist session that fell back to another target).
 */
export interface TaskResumePatch {
  specialist_revision?: string | null;
  upstream_package_version?: { from: string; to: string };
}

export interface UpstreamSessionBinding {
  runtime: "oh-my-pi";
  package_version: string;
  session_id: string;
  session_file: string;
}

/**
 * Optional `tasks.create` behaviour. `launch_key` makes `(scope, launch_key)`
 * identify one stored task regardless of the caller's `request_id`: a retry
 * after a lost acknowledgement replays the stored task, a different canonical
 * task under the same key is a `conflict`.
 */
export interface TaskCreateOptions {
  launch_key?: string;
}

export const LAUNCH_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface DurableTaskStore extends TaskService {
  readonly artifacts: ArtifactStore;
  create(
    context: RequestContext,
    task: Task,
    options?: TaskCreateOptions,
  ): Promise<Task>;
  list(context: RequestContext): Promise<Task[]>;
  listFolders(
    context: RequestContext,
    botId?: string,
  ): Promise<SessionFolder[]>;
  createFolder(
    context: RequestContext,
    input: CreateSessionFolder,
    options?: { reuseName?: boolean },
  ): Promise<SessionFolder>;
  updateFolder(
    context: RequestContext,
    folderId: string,
    input: UpdateSessionFolder,
  ): Promise<SessionFolder>;
  reorderFolders(
    context: RequestContext,
    botId: string,
    folderIds: string[],
  ): Promise<SessionFolder[]>;
  deleteFolder(context: RequestContext, folderId: string): Promise<void>;
  assignTaskFolder(
    context: RequestContext,
    taskId: string,
    folderId: string | null,
  ): Promise<Task>;
  resume(
    context: RequestContext,
    taskId: string,
    expectedRevision: number,
    patch?: TaskResumePatch,
  ): Promise<Task>;
  update(
    context: RequestContext,
    taskId: string,
    expectedRevision: number,
    patch: TaskPatch,
  ): Promise<Task>;
  appendEvent(
    context: RequestContext,
    taskId: string,
    input: AppendEventInput,
  ): Promise<EventEnvelope>;
  bindUpstreamSession(
    context: RequestContext,
    taskId: string,
    binding: UpstreamSessionBinding,
  ): Promise<void>;
  /**
   * Returns the host-private journal binding for in-process runtime resume.
   * Do not expose this method over RPC.
   */
  upstreamSession(
    context: RequestContext,
    taskId: string,
  ): Promise<UpstreamSessionBinding | null>;
  recoverInterrupted(
    context: RequestContext,
    options: { reason: string },
  ): Promise<Task[]>;
  /**
   * Shared per-task budget ledger. Each spender (foreground run, research,
   * delegation pool) owns one hold `key`. `reserveBudget` raises the hold to at
   * least `amount` only if every hold of the task still fits the task budget;
   * `recordBudget` sets the hold to the actual amount without a check.
   */
  reserveBudget?(
    context: RequestContext,
    taskId: string,
    key: string,
    amount: BudgetAmount,
  ): Promise<void>;
  recordBudget?(
    context: RequestContext,
    taskId: string,
    key: string,
    amount: BudgetAmount,
  ): Promise<void>;
  /**
   * Settles a spender's hold once its spending can no longer grow (a closed
   * room's delegation pool): the first settle sets the hold to `spent`, which
   * frees the unspent rest for the other spenders; later settles only raise it,
   * so a stale or concurrent settle never undercounts. Any successful
   * `reserveBudget` on the key reopens the hold, even one it already covers.
   */
  settleBudget?(
    context: RequestContext,
    taskId: string,
    key: string,
    spent: BudgetAmount,
  ): Promise<void>;
  /** Task ids holding `key` that has not been settled since it was reserved. */
  unsettledBudgetHolds?(
    context: RequestContext,
    key: string,
  ): Promise<string[]>;
  /** Sum of the task's holds, optionally leaving out one spender's own hold. */
  budgetCommitted?(
    context: RequestContext,
    taskId: string,
    excludeKey?: string,
  ): Promise<BudgetAmount>;
  /**
   * Shared per-task concurrency slots for background work (research jobs,
   * delegated children). One slot of `max_concurrency` is always left for the
   * foreground run. Acquiring a held slot renews it; slots lapse at
   * `expiresAt`, so a crashed holder frees its slot when its lease would.
   */
  acquireSlot?(
    context: RequestContext,
    taskId: string,
    key: string,
    lease: SlotLease,
  ): Promise<boolean>;
  releaseSlot?(
    context: RequestContext,
    taskId: string,
    key: string,
  ): Promise<void>;
  /**
   * The task's one absolute deadline (epoch ms), fixed the first time it is
   * asked for at `now + budget.max_duration_ms`. Foreground, research and
   * delegated work all stop at it; later calls never move it.
   */
  /**
   * Marks a task running and fixes its deadline (see `fixDeadline`) in one
   * transaction: either both persist or neither does.
   */
  startRun?(
    context: RequestContext,
    taskId: string,
    expectedRevision: number,
    patch: TaskPatch,
    now: number,
  ): Promise<{ task: Task; deadline: number }>;
  fixDeadline?(
    context: RequestContext,
    taskId: string,
    now: number,
  ): Promise<number>;
  close(): Promise<void>;
}

export interface SlotLease {
  now: number;
  expiresAt: number;
}

export interface BudgetAmount {
  tokens: number;
  usd: number;
}

export const BUDGET_HOLD_KEY_PATTERN = /^[A-Za-z0-9_:.-]{1,200}$/;

export type TaskStoreErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "stale_revision"
  | "invalid_transition"
  | "corrupt_record"
  | "unknown_cursor"
  | "unsafe_path"
  | "budget_exceeded"
  | "closed";

export class TaskStoreError extends Error {
  readonly code: TaskStoreErrorCode;

  constructor(code: TaskStoreErrorCode, message: string) {
    super(message);
    this.name = "TaskStoreError";
    this.code = code;
  }
}

interface ArtifactRow {
  scope_key: string;
  artifact_id: string;
  sha256: string;
  media_type: string;
  byte_length: number;
}

interface TaskRow {
  scope_key: string;
  task_id: string;
  record_json: string;
  record_sha256: string;
}

interface EventRow {
  scope_key: string;
  task_id: string;
  event_id: string;
  task_seq: number;
  record_json: string;
  record_sha256: string;
  chain_sha256: string;
}

interface InstanceRow {
  instance_id: string;
  pid: number;
  hostname: string;
  started_at: string;
  closed_at: string | null;
}

/** A task's runner row; the instance columns are null once the instance row is gone. */
type RunnerRow = Omit<InstanceRow, "instance_id"> & {
  instance_id: string | null;
};

/** Cancelling an already-cancelled task is an idempotent no-op. */
function isCancellable(status: TaskStatus): boolean {
  return status === "cancelled" || !isTerminalTaskStatus(status);
}

const NOT_FOUND_MESSAGE = "Task or artifact not found";
const MAX_EVENT_PAYLOAD_BYTES = 1024 * 1024;
const MAX_STEER_BYTES = 16 * 1024;
const unsafePath = (message: string): TaskStoreError =>
  new TaskStoreError("unsafe_path", message);
const invalidInput = (message: string): TaskStoreError =>
  new TaskStoreError("invalid_input", message);

function fail(code: TaskStoreErrorCode, message: string): never {
  throw new TaskStoreError(code, message);
}

function resumePatch(input: unknown): TaskResumePatch | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw invalidInput("Invalid resume patch");
  const keys = Object.keys(input);
  if (
    keys.length === 0 ||
    keys.some(
      (key) =>
        key !== "specialist_revision" && key !== "upstream_package_version",
    )
  )
    throw invalidInput("Resume patch must contain supported fields");
  const values = input as Record<string, unknown>;
  const patch: TaskResumePatch = {};
  if ("specialist_revision" in values) {
    const value = values.specialist_revision;
    if (value !== null && (typeof value !== "string" || value.length === 0))
      throw invalidInput("Invalid specialist revision");
    patch.specialist_revision = value as string | null;
  }
  if ("upstream_package_version" in values) {
    const version = z
      .object({ from: nonempty, to: nonempty })
      .strict()
      .safeParse(values.upstream_package_version);
    if (!version.success || version.data.from === version.data.to)
      throw invalidInput("Invalid upstream runtime version transition");
    patch.upstream_package_version = version.data;
  }
  return patch;
}

export function canonicalJson(value: unknown): string {
  return sharedCanonicalJson(value, {
    keyOrder: "integer-keys-first",
    error: (failure) =>
      invalidInput(
        failure === "cycle"
          ? "Cyclic JSON value"
          : failure === "non_plain_object"
            ? "Value is not a plain JSON object"
            : "Value is not JSON-serializable",
      ),
  });
}

function changedFields(
  from: Task,
  to: Task,
  keys: readonly (keyof Task)[],
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of keys) {
    if (canonicalJson(from[field]) !== canonicalJson(to[field]))
      changes[field] = { from: from[field], to: to[field] };
  }
  return changes;
}

function parseJson<T>(text: string, schema: z.ZodType<T>, label: string): T {
  try {
    const value: unknown = JSON.parse(text);
    const parsed = schema.safeParse(value);
    if (!parsed.success) fail("corrupt_record", `Corrupt ${label}`);
    return parsed.data;
  } catch (error) {
    if (error instanceof TaskStoreError) throw error;
    fail("corrupt_record", `Corrupt ${label}`);
  }
}

const forbiddenHostPrivateKeys = new Set([
  "session_file",
  "sessionFile",
  "journal_path",
  "journalPath",
]);

function hostPrivatePaths(binding: UpstreamSessionBinding): Set<string> {
  return new Set([
    binding.session_file,
    resolveForSafety(binding.session_file),
  ]);
}

interface PrivateNeedles {
  readonly exact: readonly string[];
  readonly roots: readonly string[];
}

function exactNeedles(paths: ReadonlySet<string>): PrivateNeedles {
  return { exact: [...paths].flatMap(textForms), roots: [] };
}

function textForms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  return escaped === value ? [value] : [value, escaped];
}

const pathSegmentChar = /[A-Za-z0-9._~-]/;

function containsRootAtBoundary(text: string, root: string): boolean {
  let index = text.indexOf(root);
  while (index !== -1) {
    const next = text[index + root.length];
    if (next === undefined || !pathSegmentChar.test(next)) return true;
    index = text.indexOf(root, index + 1);
  }
  return false;
}

function containsHostPrivateText(
  text: string,
  needles: PrivateNeedles,
): boolean {
  for (const form of needles.exact) if (text.includes(form)) return true;
  for (const root of needles.roots) {
    if (containsRootAtBoundary(text, root)) return true;
  }
  return false;
}

function containsForbiddenHostPrivateKey(value: unknown): boolean {
  const pending = [value];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== "object") continue;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const [property, child] of Object.entries(current)) {
      if (forbiddenHostPrivateKeys.has(property)) return true;
      pending.push(child);
    }
  }
  return false;
}

function scopeKey(scope: Scope): string {
  return sha256(canonicalJson(scope));
}

function scopeMatches(scopeA: Scope, scopeB: Scope): boolean {
  return canonicalJson(scopeA) === canonicalJson(scopeB);
}

function assertSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  message: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidInput(message);
  return parsed.data;
}

function assertTaskId(taskId: string): string {
  if (!nonempty.safeParse(taskId).success)
    throw invalidInput("Invalid task id");
  return taskId;
}

function assertPathComponents(rootDir: string, targetPath: string): void {
  const relative = path.relative(rootDir, targetPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw unsafePath("Path escapes task store root");
  }
  let current = rootDir;
  const rootStat = lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw unsafePath("Task store path contains a symlink");
  }
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let isSymlink = false;
    try {
      isSymlink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (isSymlink) throw unsafePath("Task store path contains a symlink");
  }
}

function ensureDirectory(rootDir: string, directory: string): void {
  const relative = path.relative(rootDir, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw unsafePath("Path escapes task store root");
  }
  let current = rootDir;
  const rootStat = lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw unsafePath("Task store path contains a symlink");
  }
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let created = false;
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw unsafePath("Task store path contains a symlink");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        mkdirSync(current, { mode: 0o700 });
        created = true;
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST")
          throw mkdirError;
        const stat = lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw unsafePath("Task store path contains a symlink");
        }
      }
    }
    if (created) chmodSync(current, 0o700);
  }
}

function fsyncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function prepareRoot(options: TaskStoreOptions): string {
  if (!path.isAbsolute(options.rootDir))
    throw invalidInput("rootDir must be absolute");
  const requestedRoot = path.resolve(options.rootDir);
  const workspaceRoots = options.workspaceRoots ?? [process.cwd()];
  const rootDir = resolveForSafety(requestedRoot);
  for (const workspaceRoot of workspaceRoots) {
    if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot)) {
      throw invalidInput("workspaceRoots must be absolute");
    }
    const workspace = resolveForSafety(workspaceRoot);
    if (
      isInsideOrEqual(workspace, rootDir) ||
      isInsideOrEqual(rootDir, workspace)
    ) {
      throw unsafePath("Task store root overlaps a workspace root");
    }
  }
  let rootStat: ReturnType<typeof lstatSync> | undefined;
  try {
    rootStat = lstatSync(requestedRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw unsafePath("Task store root must be a real directory");
    }
    if (
      typeof process.getuid === "function" &&
      rootStat.uid !== process.getuid()
    ) {
      throw unsafePath("Task store root must be owned by the current user");
    }
    const entries = requireDirectoryEntries(requestedRoot);
    if (entries.length > 0 && !entries.includes("tasks.sqlite")) {
      throw unsafePath("Task store root is not empty and has no tasks.sqlite");
    }
  } else {
    mkdirSync(requestedRoot, { recursive: true, mode: 0o700 });
  }
  chmodSync(requestedRoot, 0o700);
  return realpathSync(requestedRoot);
}

function requireDirectoryEntries(directory: string): string[] {
  return readdirSync(directory);
}

function artifactId(mediaType: string, digest: string): string {
  return `art_${sha256(`${mediaType}\n${digest}`)}`;
}

function artifactRef(mediaType: string, data: Uint8Array): ArtifactRef {
  const digest = sha256(data);
  return {
    artifact_id: artifactId(mediaType, digest),
    sha256: digest,
    media_type: mediaType,
    byte_length: data.byteLength,
  };
}

function artifactRelativePath(scopeDigest: string, digest: string): string {
  return path.join("artifacts", scopeDigest, digest.slice(0, 2), digest);
}

function ensureArtifactFile(
  rootDir: string,
  scopeDigest: string,
  ref: ArtifactRef,
  data: Uint8Array,
): void {
  const relative = artifactRelativePath(scopeDigest, ref.sha256);
  const finalPath = path.join(rootDir, relative);
  const parentDir = path.dirname(finalPath);
  ensureDirectory(rootDir, path.join(rootDir, "artifacts"));
  ensureDirectory(rootDir, path.dirname(parentDir));
  ensureDirectory(rootDir, parentDir);
  const temporaryDir = path.join(rootDir, "tmp");
  ensureDirectory(rootDir, temporaryDir);
  if (existsSync(finalPath)) {
    const stat = lstatSync(finalPath);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw unsafePath("Artifact path is not a regular file");
    const existing = readFileSync(finalPath);
    if (sha256(existing) !== ref.sha256) {
      throw new TaskStoreError(
        "corrupt_record",
        "Artifact content hash mismatch",
      );
    }
    chmodSync(finalPath, 0o600);
    return;
  }
  const tempPath = path.join(temporaryDir, `${Bun.randomUUIDv7()}.tmp`);
  const fd = openSync(
    tempPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The original write error is more useful.
    }
    throw error;
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tempPath, finalPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The rename error is more useful.
    }
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(finalPath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      sha256(readFileSync(finalPath)) !== ref.sha256
    ) {
      throw new TaskStoreError(
        "corrupt_record",
        "Artifact content hash mismatch",
      );
    }
  }
  chmodSync(finalPath, 0o600);
  fsyncDirectory(parentDir);
}

export async function createTaskStore(
  options: TaskStoreOptions,
): Promise<DurableTaskStore> {
  if (!options || typeof options.rootDir !== "string")
    throw invalidInput("rootDir must be a string");
  if (
    options.workspaceRoots !== undefined &&
    !Array.isArray(options.workspaceRoots)
  ) {
    throw invalidInput("workspaceRoots must be an array");
  }
  if (
    options.maxArtifactBytes !== undefined &&
    (!Number.isSafeInteger(options.maxArtifactBytes) ||
      options.maxArtifactBytes < 0)
  ) {
    throw invalidInput("maxArtifactBytes must be a nonnegative safe integer");
  }
  if (
    options.hostPrivateRoots !== undefined &&
    !Array.isArray(options.hostPrivateRoots)
  ) {
    throw invalidInput("hostPrivateRoots must be an array");
  }
  const configuredHostPrivateRoots = new Set<string>();
  for (const root of options.hostPrivateRoots ?? []) {
    if (typeof root !== "string" || !path.isAbsolute(root)) {
      throw invalidInput("hostPrivateRoots must be absolute non-root paths");
    }
    const lexicalRoot = path.resolve(root);
    if (lexicalRoot === path.parse(lexicalRoot).root) {
      throw invalidInput("hostPrivateRoots must be absolute non-root paths");
    }
    const realRoot = resolveForSafety(lexicalRoot);
    if (realRoot === path.parse(realRoot).root) {
      throw invalidInput("hostPrivateRoots must be absolute non-root paths");
    }
    configuredHostPrivateRoots.add(lexicalRoot);
    configuredHostPrivateRoots.add(realRoot);
  }
  const configuredRootForms = [...configuredHostPrivateRoots].flatMap(
    textForms,
  );
  const maxArtifactBytes = options.maxArtifactBytes ?? 64 * 1024 * 1024;
  const rootDir = prepareRoot(options);
  const dbPath = path.join(rootDir, "tasks.sqlite");
  if (existsSync(dbPath)) {
    const dbStat = lstatSync(dbPath);
    if (dbStat.isSymbolicLink() || !dbStat.isFile())
      throw unsafePath("tasks.sqlite must be a regular file");
  }
  const db = new Database(dbPath, { create: true, strict: true });
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;",
    );
    chmodSync(dbPath, 0o600);
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        record_sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id)
      );
      CREATE INDEX IF NOT EXISTS tasks_by_scope ON tasks (scope_key);
      CREATE TABLE IF NOT EXISTS events (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        task_seq INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        record_sha256 TEXT NOT NULL,
        chain_sha256 TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id, task_seq),
        UNIQUE (scope_key, event_id),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        scope_key TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        media_type TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        PRIMARY KEY (scope_key, artifact_id)
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        scope_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        task_id TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (scope_key, request_id, operation, task_id, input_sha256)
      );
      CREATE TABLE IF NOT EXISTS launch_keys (
        scope_key TEXT NOT NULL,
        launch_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        PRIMARY KEY (scope_key, launch_key)
      );
      CREATE TABLE IF NOT EXISTS instances (
        instance_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        hostname TEXT NOT NULL,
        started_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS task_runners (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id),
        FOREIGN KEY (instance_id) REFERENCES instances(instance_id)
      );
      CREATE TABLE IF NOT EXISTS budget_holds (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        hold_key TEXT NOT NULL,
        tokens INTEGER NOT NULL,
        usd REAL NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id, hold_key),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS budget_settlements (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        hold_key TEXT NOT NULL,
        settled_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id, hold_key),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS concurrency_slots (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        slot_key TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (scope_key, task_id, slot_key),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS task_deadlines (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        deadline INTEGER NOT NULL,
        PRIMARY KEY (scope_key, task_id),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS session_bindings (
        scope_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        record_sha256 TEXT NOT NULL,
        PRIMARY KEY (scope_key, task_id),
        FOREIGN KEY (scope_key, task_id) REFERENCES tasks(scope_key, task_id)
      );
      CREATE TABLE IF NOT EXISTS session_folders (
        folder_id TEXT PRIMARY KEY NOT NULL,
        scope_key TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL,
        icon TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_folders_order
        ON session_folders(scope_key, bot_id, sort_order);
    `);
    db.transaction(() => {
      const columns = db.query("PRAGMA table_info(tasks)").all() as {
        name: string;
      }[];
      for (const column of [
        "created_by_kind",
        "created_by_bot_id",
        "folder_id",
        "requested_model_id",
        "requested_skill_ids",
        "updated_at",
      ]) {
        if (!columns.some(({ name }) => name === column))
          db.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
      }
    }).immediate();
    const format = db
      .query("SELECT value FROM meta WHERE key = 'format_version'")
      .get() as { value: string } | null;
    if (format && Number(format.value) !== TASK_STORE_FORMAT_VERSION) {
      fail(
        "corrupt_record",
        `Unsupported task store format version: ${format.value}`,
      );
    }
    if (!format) {
      const insertFormat = db.transaction(() => {
        db.query(
          "INSERT INTO meta (key, value) VALUES ('format_version', ?)",
        ).run(String(TASK_STORE_FORMAT_VERSION));
      });
      insertFormat.immediate();
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const instanceId = Bun.randomUUIDv7();
  const instanceRecord: InstanceRow = {
    instance_id: instanceId,
    pid: process.pid,
    hostname: hostname(),
    started_at: new Date().toISOString(),
    closed_at: null,
  };
  const insertInstance = db.transaction(() => {
    db.query(
      "INSERT INTO instances (instance_id, pid, hostname, started_at, closed_at) VALUES (?, ?, ?, ?, NULL)",
    ).run(
      instanceRecord.instance_id,
      instanceRecord.pid,
      instanceRecord.hostname,
      instanceRecord.started_at,
    );
  });
  insertInstance.immediate();

  let closed = false;
  const checkOpen = (): void => {
    if (closed) fail("closed", "Task store is closed");
  };
  const contextFor = (
    context: RequestContext,
  ): { context: RequestContext; scopeKey: string } => {
    checkOpen();
    const parsed = assertSchema(
      RequestContextSchema,
      context,
      "Invalid request context",
    );
    return { context: parsed, scopeKey: scopeKey(parsed.scope) };
  };
  const taskRow = (key: string, taskId: string): TaskRow => {
    const row = db
      .query(
        "SELECT scope_key, task_id, record_json, record_sha256 FROM tasks WHERE scope_key = ? AND task_id = ?",
      )
      .get(key, taskId) as TaskRow | null;
    if (!row) fail("not_found", NOT_FOUND_MESSAGE);
    return row;
  };
  const taskArtifact = (
    key: string,
    id: string,
  ): Omit<ArtifactRow, "scope_key" | "artifact_id"> | null =>
    db
      .query(
        "SELECT sha256, media_type, byte_length FROM artifacts WHERE scope_key = ? AND artifact_id = ?",
      )
      .get(key, id) as Omit<ArtifactRow, "scope_key" | "artifact_id"> | null;
  const verifyTaskRow = (
    row: TaskRow,
    artifacts?: Map<string, NonNullable<ReturnType<typeof taskArtifact>>>,
  ): Task => {
    let value: unknown;
    try {
      value = JSON.parse(row.record_json);
    } catch {
      fail("corrupt_record", "Corrupt task record");
    }
    const canonical = canonicalJson(value);
    if (sha256(canonical) !== row.record_sha256)
      fail("corrupt_record", "Corrupt task record");
    const parsed = TaskSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.task_id !== row.task_id ||
      scopeKey(parsed.data.scope) !== row.scope_key
    ) {
      fail("corrupt_record", "Corrupt task record");
    }
    for (const ref of parsed.data.artifacts) {
      const cached = artifacts?.get(ref.artifact_id);
      const artifact = cached ?? taskArtifact(row.scope_key, ref.artifact_id);
      if (
        !artifact ||
        artifact.sha256 !== ref.sha256 ||
        artifact.media_type !== ref.media_type ||
        artifact.byte_length !== ref.byte_length ||
        (!cached && artifactId(ref.media_type, ref.sha256) !== ref.artifact_id)
      ) {
        fail("corrupt_record", "Corrupt task artifact reference");
      }
      if (!cached) artifacts?.set(ref.artifact_id, artifact);
    }
    return parsed.data;
  };
  const readTask = (key: string, taskId: string): Task =>
    verifyTaskRow(taskRow(key, taskId));
  const folderFields =
    "folder_id, bot_id, name, icon, sort_order, created_at, updated_at";
  const listFolders = (key: string, botId?: string): SessionFolder[] =>
    db
      .query(`SELECT ${folderFields} FROM session_folders
      WHERE scope_key = ? ${botId === undefined ? "" : "AND bot_id = ?"}
      ORDER BY sort_order, created_at, folder_id`)
      .all(key, ...(botId === undefined ? [] : [botId]))
      .map((row) => SessionFolderSchema.parse(row));
  const readFolder = (key: string, folderId: string): SessionFolder => {
    const id = assertSchema(
      SessionMetadataIdSchema,
      folderId,
      "Invalid folder ID",
    );
    const row = db
      .query(
        `SELECT ${folderFields} FROM session_folders WHERE scope_key = ? AND folder_id = ?`,
      )
      .get(key, id);
    if (!row) fail("not_found", "Session folder not found");
    return SessionFolderSchema.parse(row);
  };
  const validateTaskFolder = (key: string, task: Task): void => {
    if (
      (task.created_by_kind === "bot") !==
      (task.created_by_bot_id !== undefined)
    )
      throw invalidInput(
        "Bot-created sessions require a bot ID; user sessions cannot claim one",
      );
    if (!task.folder_id) return;
    const folder = readFolder(key, task.folder_id);
    if (
      task.created_by_kind === "bot" &&
      folder.bot_id !== task.created_by_bot_id
    )
      throw invalidInput("The session folder belongs to another bot");
  };
  const saveFolder = (key: string, folder: SessionFolder): SessionFolder => {
    db.query(`UPDATE session_folders SET name = ?, icon = ?, sort_order = ?, updated_at = ?
      WHERE scope_key = ? AND folder_id = ?`).run(
      folder.name,
      folder.icon,
      folder.sort_order,
      folder.updated_at,
      key,
      folder.folder_id,
    );
    return folder;
  };
  const assertHold = (holdKey: string, amount: BudgetAmount): void => {
    if (
      typeof holdKey !== "string" ||
      !BUDGET_HOLD_KEY_PATTERN.test(holdKey) ||
      !amount ||
      !Number.isFinite(amount.tokens) ||
      amount.tokens < 0 ||
      !Number.isFinite(amount.usd) ||
      amount.usd < 0
    )
      throw invalidInput("Invalid budget hold");
  };
  const holdRow = (key: string, taskId: string, holdKey: string) =>
    db
      .query(
        "SELECT tokens, usd FROM budget_holds WHERE scope_key = ? AND task_id = ? AND hold_key = ?",
      )
      .get(key, taskId, holdKey) as BudgetAmount | null;
  const sumHolds = (
    key: string,
    taskId: string,
    excludeKey: string,
  ): BudgetAmount => {
    const rows = db
      .query(
        "SELECT tokens, usd FROM budget_holds WHERE scope_key = ? AND task_id = ? AND hold_key != ?",
      )
      .all(key, taskId, excludeKey) as BudgetAmount[];
    let tokens = 0;
    let usd = 0;
    for (const row of rows) {
      tokens += row.tokens;
      usd += row.usd;
    }
    return { tokens, usd };
  };
  const writeHold = (
    key: string,
    taskId: string,
    holdKey: string,
    amount: BudgetAmount,
  ): void => {
    db.query(
      `INSERT INTO budget_holds (scope_key, task_id, hold_key, tokens, usd, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope_key, task_id, hold_key)
       DO UPDATE SET tokens = excluded.tokens, usd = excluded.usd, updated_at = excluded.updated_at`,
    ).run(
      key,
      taskId,
      holdKey,
      amount.tokens,
      amount.usd,
      new Date().toISOString(),
    );
  };
  const insertArtifactRow = (key: string, ref: ArtifactRef): void => {
    db.query(
      "INSERT OR IGNORE INTO artifacts (scope_key, artifact_id, sha256, media_type, byte_length) VALUES (?, ?, ?, ?, ?)",
    ).run(key, ref.artifact_id, ref.sha256, ref.media_type, ref.byte_length);
    const row = db
      .query(
        "SELECT scope_key, artifact_id, sha256, media_type, byte_length FROM artifacts WHERE scope_key = ? AND artifact_id = ?",
      )
      .get(key, ref.artifact_id) as ArtifactRow | null;
    if (
      !row ||
      row.sha256 !== ref.sha256 ||
      row.media_type !== ref.media_type ||
      row.byte_length !== ref.byte_length
    ) {
      fail(
        "conflict",
        "Artifact reference conflicts with an existing artifact",
      );
    }
  };
  const assertArtifactOwned = (key: string, refInput: unknown): ArtifactRef => {
    const ref = assertSchema(
      ArtifactRefSchema,
      refInput,
      "Invalid artifact reference",
    );
    if (artifactId(ref.media_type, ref.sha256) !== ref.artifact_id) {
      throw invalidInput("Artifact reference does not match its content hash");
    }
    const row = db
      .query(
        "SELECT scope_key, artifact_id, sha256, media_type, byte_length FROM artifacts WHERE scope_key = ? AND artifact_id = ?",
      )
      .get(key, ref.artifact_id) as ArtifactRow | null;
    if (
      !row ||
      row.sha256 !== ref.sha256 ||
      row.media_type !== ref.media_type ||
      row.byte_length !== ref.byte_length
    ) {
      throw invalidInput("Artifact is not owned by this scope");
    }
    return ref;
  };
  const prepareArtifact = (
    scope: Scope,
    data: Uint8Array,
    mediaType: string,
  ): ArtifactRef => {
    if (
      !(data instanceof Uint8Array) ||
      typeof mediaType !== "string" ||
      mediaType.length === 0
    ) {
      throw invalidInput("Invalid artifact data or media type");
    }
    if (data.byteLength > maxArtifactBytes)
      throw invalidInput("Artifact exceeds maxArtifactBytes");
    const ref = artifactRef(mediaType, data);
    ensureArtifactFile(rootDir, scopeKey(scope), ref, data);
    return ref;
  };
  const preparePayloadArtifact = (
    scope: Scope,
    payload: unknown,
    enforceEventLimit = false,
  ): {
    ref: ArtifactRef;
    bytes: Uint8Array;
  } => {
    const json = canonicalJson(payload);
    const bytes = new TextEncoder().encode(json);
    if (enforceEventLimit && bytes.byteLength > MAX_EVENT_PAYLOAD_BYTES) {
      throw invalidInput("Event payload exceeds 1 MiB");
    }
    const ref = prepareArtifact(scope, bytes, "application/json");
    return { ref, bytes };
  };
  const verifyEventRow = (
    row: EventRow,
    key: string,
    taskId: string,
  ): EventEnvelope => {
    let value: unknown;
    try {
      value = JSON.parse(row.record_json);
    } catch {
      fail("corrupt_record", "Corrupt event record");
    }
    if (sha256(canonicalJson(value)) !== row.record_sha256)
      fail("corrupt_record", "Corrupt event record");
    const parsed = EventEnvelopeSchema.safeParse(value);
    if (
      !parsed.success ||
      row.scope_key !== key ||
      row.task_id !== taskId ||
      scopeKey(parsed.data.scope) !== key ||
      parsed.data.task_id !== taskId ||
      parsed.data.event_id !== row.event_id
    ) {
      fail("corrupt_record", "Corrupt event record");
    }
    const artifact = db
      .query(
        "SELECT artifact_id, sha256, media_type, byte_length FROM artifacts WHERE scope_key = ? AND artifact_id = ?",
      )
      .get(key, parsed.data.payload.artifact_id) as Omit<
      ArtifactRow,
      "scope_key"
    > | null;
    if (
      !artifact ||
      artifact.sha256 !== parsed.data.payload.sha256 ||
      artifact.media_type !== parsed.data.payload.media_type ||
      artifact.byte_length !== parsed.data.payload.byte_length ||
      artifactId(parsed.data.payload.media_type, parsed.data.payload.sha256) !==
        parsed.data.payload.artifact_id
    ) {
      fail("corrupt_record", "Corrupt event payload reference");
    }
    return parsed.data;
  };
  const verifiedEvents = (key: string, taskId: string): EventEnvelope[] => {
    const rows = db
      .query(
        "SELECT scope_key, task_id, event_id, task_seq, record_json, record_sha256, chain_sha256 FROM events WHERE scope_key = ? AND task_id = ? ORDER BY task_seq",
      )
      .all(key, taskId) as EventRow[];
    let previousId: string | null = null;
    let previousChain = "";
    return rows.map((row, index) => {
      const event = verifyEventRow(row, key, taskId);
      if (
        row.task_seq !== index + 1 ||
        event.parent_event_id !== previousId ||
        sha256(`${previousChain}${row.record_sha256}`) !== row.chain_sha256
      ) {
        fail("corrupt_record", "Corrupt event chain");
      }
      previousId = event.event_id;
      previousChain = row.chain_sha256;
      return event;
    });
  };
  const verifiedEventTail = (
    key: string,
    taskId: string,
  ): EventEnvelope | null => {
    const rows = db
      .query(
        "SELECT scope_key, task_id, event_id, task_seq, record_json, record_sha256, chain_sha256 FROM events WHERE scope_key = ? AND task_id = ? ORDER BY task_seq DESC LIMIT 2",
      )
      .all(key, taskId) as EventRow[];
    const tailRow = rows[0];
    if (!tailRow) return null;
    const tail = verifyEventRow(tailRow, key, taskId);
    const previous = rows[1];
    if (previous) {
      if (
        previous.scope_key !== key ||
        previous.task_id !== taskId ||
        tailRow.task_seq !== previous.task_seq + 1 ||
        tail.parent_event_id !== previous.event_id ||
        sha256(`${previous.chain_sha256}${tailRow.record_sha256}`) !==
          tailRow.chain_sha256
      ) {
        fail("corrupt_record", "Corrupt event chain");
      }
    } else if (
      tailRow.task_seq !== 1 ||
      tail.parent_event_id !== null ||
      sha256(tailRow.record_sha256) !== tailRow.chain_sha256
    ) {
      fail("corrupt_record", "Corrupt event chain");
    }
    return tail;
  };
  const insertTaskRecord = (key: string, task: Task): void => {
    const json = canonicalJson(task);
    if (containsHostPrivateText(json, privateNeedles(key))) {
      throw invalidInput("Task must not contain the upstream journal path");
    }
    db.query(
      "INSERT INTO tasks (scope_key, task_id, record_json, record_sha256, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(key, task.task_id, json, sha256(json), new Date().toISOString());
    saveTaskMetadata(key, task);
  };
  const saveTaskMetadata = (key: string, task: Task): void => {
    db.query(`UPDATE tasks SET created_by_kind = ?, created_by_bot_id = ?, folder_id = ?,
      requested_model_id = ?, requested_skill_ids = ?, updated_at = ? WHERE scope_key = ? AND task_id = ?`).run(
      task.created_by_kind ?? null,
      task.created_by_bot_id ?? null,
      task.folder_id ?? null,
      task.requested_model_id ?? null,
      task.requested_skill_ids === undefined
        ? null
        : JSON.stringify(task.requested_skill_ids),
      new Date().toISOString(),
      key,
      task.task_id,
    );
  };
  const saveTaskRecord = (key: string, task: Task): void => {
    const json = canonicalJson(task);
    if (containsHostPrivateText(json, privateNeedles(key))) {
      throw invalidInput("Task must not contain the upstream journal path");
    }
    const result = db
      .query(
        "UPDATE tasks SET record_json = ?, record_sha256 = ? WHERE scope_key = ? AND task_id = ?",
      )
      .run(json, sha256(json), key, task.task_id);
    if (result.changes !== 1) fail("not_found", NOT_FOUND_MESSAGE);
    saveTaskMetadata(key, task);
  };
  const insertEventRecord = (
    key: string,
    task: Task,
    event: EventEnvelope,
    payloadBytes: Uint8Array,
  ): void => {
    const events = db
      .query(
        "SELECT event_id, chain_sha256, task_seq FROM events WHERE scope_key = ? AND task_id = ? ORDER BY task_seq DESC LIMIT 1",
      )
      .get(key, task.task_id) as {
      event_id: string;
      chain_sha256: string;
      task_seq: number;
    } | null;
    const seq = events ? events.task_seq + 1 : 1;
    const previousId = events?.event_id ?? null;
    if (event.parent_event_id !== previousId)
      fail("corrupt_record", "Invalid event parent");
    const json = canonicalJson(event);
    const digest = sha256(json);
    const chain = sha256(`${events?.chain_sha256 ?? ""}${digest}`);
    assertPublishable(key, event, payloadBytes);
    db.query(
      "INSERT INTO events (scope_key, task_id, event_id, task_seq, record_json, record_sha256, chain_sha256) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(key, task.task_id, event.event_id, seq, json, digest, chain);
    if (task.created_by_kind === "bot")
      db.query(
        "UPDATE tasks SET updated_at = ? WHERE scope_key = ? AND task_id = ?",
      ).run(new Date().toISOString(), key, task.task_id);
  };
  const buildEvent = (
    task: Task,
    input: {
      event_type: EventEnvelope["event_type"];
      run_id: string;
      producer: string;
      versions: Array<{ component: string; revision: string }>;
      payload: ArtifactRef;
      source_event_ids?: string[];
      usage?: EventEnvelope["usage"];
      parent_event_id: string | null;
    },
  ): EventEnvelope => {
    const eventBase: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      event_id: `evt_${Bun.randomUUIDv7()}`,
      scope: task.scope,
      session_id: task.session_id,
      task_id: task.task_id,
      occurred_at: new Date().toISOString(),
      event_type: input.event_type,
      parent_event_id: input.parent_event_id,
      run_id: input.run_id,
      producer: input.producer,
      versions: input.versions,
      payload: input.payload,
      source_event_ids: input.source_event_ids ?? [],
      access: "private",
    };
    if (input.usage !== undefined) eventBase.usage = input.usage;
    return assertSchema(
      EventEnvelopeSchema,
      eventBase,
      "Invalid event envelope",
    );
  };
  const lifecycleEvent = (
    context: RequestContext,
    task: Task,
    eventType: "task.created" | "task.updated",
    payloadRef: ArtifactRef,
  ): EventEnvelope => {
    const tail = verifiedEventTail(scopeKey(task.scope), task.task_id);
    return buildEvent(task, {
      event_type: eventType,
      run_id: context.request_id,
      producer: "mars.tasks",
      versions: [{ component: "@mars/tasks", revision: "format-1" }],
      payload: payloadRef,
      parent_event_id: tail?.event_id ?? null,
    });
  };
  const idemKeyInput = (value: unknown): string => sha256(canonicalJson(value));
  const getIdempotent = (
    key: string,
    requestId: string,
    operation: string,
    taskId: string,
    inputHash: string,
  ): string | null => {
    const row = db
      .query(
        "SELECT result_json FROM idempotency WHERE scope_key = ? AND request_id = ? AND operation = ? AND task_id = ? AND input_sha256 = ?",
      )
      .get(key, requestId, operation, taskId, inputHash) as {
      result_json: string;
    } | null;
    return row?.result_json ?? null;
  };
  const saveIdempotent = (
    key: string,
    requestId: string,
    operation: string,
    taskId: string,
    inputHash: string,
    result: unknown,
  ): void => {
    db.query(
      "INSERT INTO idempotency (scope_key, request_id, operation, task_id, input_sha256, result_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(key, requestId, operation, taskId, inputHash, canonicalJson(result));
  };
  const taskFromIdempotency = (
    value: string,
    key: string,
    taskId: string,
  ): Task => {
    const task = parseJson(value, TaskSchema, "idempotency result");
    if (task.task_id !== taskId || scopeKey(task.scope) !== key) {
      fail("corrupt_record", "Corrupt idempotency result");
    }
    return task;
  };
  const setRunner = (key: string, taskId: string): void => {
    db.query(
      "INSERT INTO task_runners (scope_key, task_id, instance_id) VALUES (?, ?, ?) ON CONFLICT(scope_key, task_id) DO UPDATE SET instance_id = excluded.instance_id",
    ).run(key, taskId, instanceId);
  };
  const readRunner = (key: string, taskId: string): RunnerRow | null =>
    db
      .query(
        "SELECT i.instance_id, i.pid, i.hostname, i.started_at, i.closed_at FROM task_runners r LEFT JOIN instances i ON i.instance_id = r.instance_id WHERE r.scope_key = ? AND r.task_id = ?",
      )
      .get(key, taskId) as RunnerRow | null;
  const clearRunner = (key: string, taskId: string): void => {
    db.query(
      "DELETE FROM task_runners WHERE scope_key = ? AND task_id = ?",
    ).run(key, taskId);
  };
  const validateTaskArtifacts = (key: string, task: Task): void => {
    for (const ref of task.artifacts) assertArtifactOwned(key, ref);
  };
  type BindingRow = Pick<TaskRow, "record_json" | "record_sha256">;
  const verifyBindingRow = (row: BindingRow): UpstreamSessionBinding => {
    let value: unknown;
    try {
      value = JSON.parse(row.record_json);
    } catch {
      fail("corrupt_record", "Corrupt upstream session binding");
    }
    if (sha256(canonicalJson(value)) !== row.record_sha256) {
      fail("corrupt_record", "Corrupt upstream session binding");
    }
    const parsed = bindingSchema.safeParse(value);
    if (!parsed.success)
      fail("corrupt_record", "Corrupt upstream session binding");
    return parsed.data;
  };
  const readBinding = (
    key: string,
    taskId: string,
  ): UpstreamSessionBinding | null => {
    const row = db
      .query(
        "SELECT record_json, record_sha256 FROM session_bindings WHERE scope_key = ? AND task_id = ?",
      )
      .get(key, taskId) as BindingRow | null;
    return row ? verifyBindingRow(row) : null;
  };
  const hostPrivatePathsForScope = (key: string): Set<string> => {
    const rows = db
      .query(
        "SELECT record_json, record_sha256 FROM session_bindings WHERE scope_key = ?",
      )
      .all(key) as BindingRow[];
    const paths = new Set<string>();
    for (const row of rows) {
      for (const privatePath of hostPrivatePaths(verifyBindingRow(row))) {
        paths.add(privatePath);
      }
    }
    return paths;
  };
  const privateNeedles = (key: string): PrivateNeedles => ({
    exact: [...hostPrivatePathsForScope(key)].flatMap(textForms),
    roots: configuredRootForms,
  });
  const assertNoHostPathLeak = (key: string, value: unknown): void => {
    const paths = privateNeedles(key);
    const pending = [value];
    const visited = new WeakSet<object>();
    while (pending.length > 0) {
      const current = pending.pop();
      if (typeof current === "string") {
        if (containsHostPrivateText(current, paths)) {
          throw invalidInput(
            "Event payload must not contain the upstream journal path",
          );
        }
        continue;
      }
      if (current === null || typeof current !== "object") continue;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const [property, child] of Object.entries(current)) {
        if (
          forbiddenHostPrivateKeys.has(property) ||
          containsHostPrivateText(property, paths)
        ) {
          throw invalidInput(
            "Event payload must not contain the upstream journal path",
          );
        }
        pending.push(child);
      }
    }
  };
  const assertPublishable = (
    key: string,
    event: EventEnvelope,
    payloadBytes: Uint8Array,
  ): void => {
    const needles = privateNeedles(key);
    if (
      containsHostPrivateText(canonicalJson(event), needles) ||
      containsHostPrivateText(new TextDecoder().decode(payloadBytes), needles)
    ) {
      throw invalidInput("Event must not contain the upstream journal path");
    }
  };
  const bindingSchema = z
    .object({
      runtime: z.literal("oh-my-pi"),
      package_version: nonempty,
      session_id: nonempty,
      session_file: z.string().min(1).refine(path.isAbsolute),
    })
    .strict();
  const appendEventSchema = z
    .object({
      event_type: EventEnvelopeSchema.shape.event_type,
      run_id: nonempty,
      producer: nonempty,
      versions: z.array(VersionRefSchema).min(1),
      payload: z.custom<unknown>((value) => value !== undefined),
      source_event_ids: z.array(nonempty).optional(),
      usage: z
        .object({
          input_tokens: z.number().int().nonnegative(),
          output_tokens: z.number().int().nonnegative(),
          cost_usd: z.number().finite().nonnegative().nullable(),
        })
        .strict()
        .optional(),
    })
    .strict();

  const readArtifactBytes = (key: string, refInput: unknown): Uint8Array => {
    const ref = assertSchema(
      ArtifactRefSchema,
      refInput,
      "Invalid artifact reference",
    );
    if (artifactId(ref.media_type, ref.sha256) !== ref.artifact_id) {
      throw invalidInput("Artifact reference does not match its content hash");
    }
    const row = db
      .query(
        "SELECT scope_key, artifact_id, sha256, media_type, byte_length FROM artifacts WHERE scope_key = ? AND artifact_id = ?",
      )
      .get(key, ref.artifact_id) as ArtifactRow | null;
    if (!row) fail("not_found", NOT_FOUND_MESSAGE);
    if (
      row.sha256 !== ref.sha256 ||
      row.media_type !== ref.media_type ||
      row.byte_length !== ref.byte_length
    ) {
      throw invalidInput("Artifact reference does not match stored artifact");
    }
    const relative = artifactRelativePath(key, row.sha256);
    const filePath = path.join(rootDir, relative);
    assertPathComponents(rootDir, filePath);
    let fd: number;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      fail("corrupt_record", "Artifact file is missing or unsafe");
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile())
        fail("corrupt_record", "Artifact is not a regular file");
      const data = readFileSync(fd);
      if (data.byteLength !== row.byte_length || sha256(data) !== row.sha256) {
        fail("corrupt_record", "Artifact content hash mismatch");
      }
      return new Uint8Array(data);
    } finally {
      closeSync(fd);
    }
  };
  const assertTaskHistoryDoesNotContainPaths = (
    key: string,
    task: Task,
    bound: ReadonlySet<string>,
  ): void => {
    const paths = exactNeedles(bound);
    const reject = (): never => {
      throw invalidInput(
        "Task history already contains the upstream journal path",
      );
    };
    if (containsHostPrivateText(canonicalJson(task), paths)) reject();
    for (const event of verifiedEvents(key, task.task_id)) {
      if (containsHostPrivateText(canonicalJson(event), paths)) reject();
      const payloadText = new TextDecoder().decode(
        readArtifactBytes(key, event.payload),
      );
      if (containsHostPrivateText(payloadText, paths)) reject();
    }
  };

  const verifyArtifactPrivacy = (data: Uint8Array, needles: PrivateNeedles) => {
    if (containsHostPrivateText(new TextDecoder().decode(data), needles))
      fail("corrupt_record", "Artifact contains host-private data");
  };
  const artifactStore: ArtifactStore = {
    async put(context, data, mediaType) {
      const { scopeKey: key, context: parsed } = contextFor(context);
      if (
        !(data instanceof Uint8Array) ||
        typeof mediaType !== "string" ||
        mediaType.length === 0
      ) {
        throw invalidInput("Invalid artifact data or media type");
      }
      if (data.byteLength > maxArtifactBytes)
        throw invalidInput("Artifact exceeds maxArtifactBytes");
      const text = new TextDecoder().decode(data);
      if (containsHostPrivateText(text, privateNeedles(key))) {
        throw invalidInput(
          "Artifact must not contain the upstream journal path",
        );
      }
      const ref = prepareArtifact(parsed.scope, data, mediaType);
      const transaction = db.transaction(() => {
        if (containsHostPrivateText(text, privateNeedles(key))) {
          throw invalidInput(
            "Artifact must not contain the upstream journal path",
          );
        }
        insertArtifactRow(key, ref);
      });
      transaction.immediate();
      return ref;
    },
    async get(context, refInput) {
      const { scopeKey: key } = contextFor(context);
      const data = readArtifactBytes(key, refInput);
      verifyArtifactPrivacy(data, privateNeedles(key));
      return data;
    },
    async verifyBatch(context, refs, verify) {
      const { scopeKey: key } = contextFor(context);
      if (!refs.length) return;
      db.transaction(() => {
        const needles = privateNeedles(key);
        for (const ref of refs) {
          const data = readArtifactBytes(key, ref);
          verifyArtifactPrivacy(data, needles);
          verify(data);
        }
      })();
    },
  };

  const readDeadline = (key: string, taskId: string): number | undefined =>
    (
      db
        .query(
          "SELECT deadline FROM task_deadlines WHERE scope_key = ? AND task_id = ?",
        )
        .get(key, taskId) as { deadline: number } | null
    )?.deadline;
  const insertDeadline = (
    key: string,
    taskId: string,
    deadline: number,
  ): number => {
    db.query(
      "INSERT OR IGNORE INTO task_deadlines (scope_key, task_id, deadline) VALUES (?, ?, ?)",
    ).run(key, taskId, deadline);
    return readDeadline(key, taskId) as number;
  };
  const applyUpdate = async (
    context: RequestContext,
    taskId: string,
    expectedRevision: number,
    patchInput: TaskPatch,
    fixAt?: number,
  ): Promise<{ task: Task; deadline: number | undefined }> => {
    const { context: parsedContext, scopeKey: key } = contextFor(context);
    assertTaskId(taskId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw invalidInput("Invalid expected revision");
    if (
      patchInput === null ||
      typeof patchInput !== "object" ||
      Array.isArray(patchInput)
    ) {
      throw invalidInput("Invalid task patch");
    }
    const patch = patchInput as Record<string, unknown>;
    const keys = Object.keys(patch) as (keyof Task)[];
    if (
      keys.length === 0 ||
      keys.some(
        (field) =>
          ![
            "status",
            "artifacts",
            "specialist_revision",
            "folder_id",
            "requested_model_id",
            "requested_skill_ids",
          ].includes(field),
      )
    ) {
      throw invalidInput("Task patch must contain supported fields");
    }
    if ("status" in patch)
      assertSchema(TaskStatusSchema, patch.status, "Invalid task status");
    if ("artifacts" in patch && !Array.isArray(patch.artifacts))
      throw invalidInput("Invalid task artifacts");
    if (
      "specialist_revision" in patch &&
      patch.specialist_revision !== null &&
      (typeof patch.specialist_revision !== "string" ||
        patch.specialist_revision.length === 0)
    ) {
      throw invalidInput("Invalid specialist revision");
    }
    const inputHash = idemKeyInput({ expectedRevision, patch });
    const replay = getIdempotent(
      key,
      parsedContext.request_id,
      "update",
      taskId,
      inputHash,
    );
    if (replay !== null)
      return {
        task: taskFromIdempotency(replay, key, taskId),
        deadline: readDeadline(key, taskId),
      };
    const snapshot = readTask(key, taskId);
    const prospective = assertSchema(
      TaskSchema,
      { ...snapshot, ...patch, revision: snapshot.revision + 1 },
      "Invalid task patch",
    );
    const changed = changedFields(snapshot, prospective, keys);
    if (Object.keys(changed).length === 0)
      throw invalidInput("Task patch makes no changes");
    const payload = {
      change: "updated",
      changes: changed,
      from_revision: snapshot.revision,
      to_revision: snapshot.revision + 1,
    };
    const prepared = preparePayloadArtifact(snapshot.scope, payload);
    const transaction = db.transaction(() => {
      const replay = getIdempotent(
        key,
        parsedContext.request_id,
        "update",
        taskId,
        inputHash,
      );
      if (replay !== null)
        return {
          task: taskFromIdempotency(replay, key, taskId),
          deadline: readDeadline(key, taskId),
        };
      const current = readTask(key, taskId);
      if (current.revision !== expectedRevision)
        fail("stale_revision", "Task revision is stale");
      const next = assertSchema(
        TaskSchema,
        { ...current, ...patch, revision: current.revision + 1 },
        "Invalid task patch",
      );
      const actualChanges = changedFields(current, next, keys);
      if (Object.keys(actualChanges).length === 0)
        throw invalidInput("Task patch makes no changes");
      if (
        "status" in actualChanges &&
        !canTransition(current.status, next.status)
      ) {
        fail("invalid_transition", "Task status transition is not allowed");
      }
      if ("folder_id" in actualChanges) validateTaskFolder(key, next);
      if (
        current.status !== "pending" &&
        ("requested_model_id" in actualChanges ||
          "requested_skill_ids" in actualChanges)
      )
        throw invalidInput(
          "Model and skill selections can only be updated on pending sessions",
        );
      validateTaskArtifacts(key, next);
      insertArtifactRow(key, prepared.ref);
      saveTaskRecord(key, next);
      if (current.status !== "running" && next.status === "running")
        setRunner(key, taskId);
      else if (current.status === "running" && next.status !== "running")
        clearRunner(key, taskId);
      const deadline =
        fixAt === undefined
          ? undefined
          : insertDeadline(key, taskId, fixAt + next.budget.max_duration_ms);
      const event = lifecycleEvent(
        parsedContext,
        next,
        "task.updated",
        prepared.ref,
      );
      insertEventRecord(key, next, event, prepared.bytes);
      saveIdempotent(
        key,
        parsedContext.request_id,
        "update",
        taskId,
        inputHash,
        next,
      );
      return { task: next, deadline };
    });
    return transaction.immediate();
  };
  const store: DurableTaskStore = {
    artifacts: artifactStore,
    async create(context, taskInput, options) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      const task = assertSchema(TaskSchema, taskInput, "Invalid task");
      const launchKey = options?.launch_key;
      if (launchKey !== undefined && !LAUNCH_KEY_PATTERN.test(launchKey)) {
        throw invalidInput("Invalid launch key");
      }
      if (
        task.status !== "pending" ||
        task.revision !== 0 ||
        !scopeMatches(task.scope, parsedContext.scope)
      ) {
        throw invalidInput(
          "New tasks must be pending at revision 0 in the request scope",
        );
      }
      const inputHash = idemKeyInput(task);
      const prepared = preparePayloadArtifact(task.scope, { task });
      const transaction = db.transaction(() => {
        if (launchKey !== undefined) {
          const launched = db
            .query(
              "SELECT task_id, input_sha256 FROM launch_keys WHERE scope_key = ? AND launch_key = ?",
            )
            .get(key, launchKey) as {
            task_id: string;
            input_sha256: string;
          } | null;
          if (launched !== null) {
            if (
              launched.task_id !== task.task_id ||
              launched.input_sha256 !== inputHash
            ) {
              fail("conflict", "Launch key is bound to a different task");
            }
            return readTask(key, task.task_id);
          }
        }
        const replay = getIdempotent(
          key,
          parsedContext.request_id,
          "create",
          task.task_id,
          inputHash,
        );
        if (replay !== null) {
          // A request-id replay that now carries a launch key binds it in the
          // same transaction (no row exists for it, see above), unless the
          // task already has a different key; an unkeyed replay is unchanged.
          if (launchKey !== undefined) {
            const bound = db
              .query(
                "SELECT launch_key FROM launch_keys WHERE scope_key = ? AND task_id = ?",
              )
              .get(key, task.task_id) as { launch_key: string } | null;
            if (bound !== null && bound.launch_key !== launchKey) {
              fail("conflict", "Task is bound to a different launch key");
            }
            if (bound === null) {
              db.query(
                "INSERT INTO launch_keys (scope_key, launch_key, task_id, input_sha256) VALUES (?, ?, ?, ?)",
              ).run(key, launchKey, task.task_id, inputHash);
            }
          }
          return taskFromIdempotency(replay, key, task.task_id);
        }
        if (
          db
            .query(
              "SELECT 1 AS found FROM tasks WHERE scope_key = ? AND task_id = ?",
            )
            .get(key, task.task_id)
        ) {
          fail("conflict", "Task already exists");
        }
        validateTaskArtifacts(key, task);
        validateTaskFolder(key, task);
        insertArtifactRow(key, prepared.ref);
        insertTaskRecord(key, task);
        const event = lifecycleEvent(
          parsedContext,
          task,
          "task.created",
          prepared.ref,
        );
        insertEventRecord(key, task, event, prepared.bytes);
        saveIdempotent(
          key,
          parsedContext.request_id,
          "create",
          task.task_id,
          inputHash,
          task,
        );
        if (launchKey !== undefined) {
          db.query(
            "INSERT INTO launch_keys (scope_key, launch_key, task_id, input_sha256) VALUES (?, ?, ?, ?)",
          ).run(key, launchKey, task.task_id, inputHash);
        }
        return task;
      });
      return transaction.immediate();
    },
    async inspect(context, taskId) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      return readTask(key, taskId);
    },
    async list(context) {
      const { scopeKey: key } = contextFor(context);
      return db.transaction(() => {
        const rows = db
          .query(
            "SELECT scope_key, task_id, record_json, record_sha256, COALESCE(updated_at, created_at) AS updated_at FROM tasks WHERE scope_key = ? ORDER BY rowid",
          )
          .all(key) as (TaskRow & { updated_at: string })[];
        const artifacts = new Map<
          string,
          NonNullable<ReturnType<typeof taskArtifact>>
        >();
        return rows.map((row) => {
          const task = verifyTaskRow(row, artifacts);
          return task.created_by_kind === "bot"
            ? { ...task, updated_at: row.updated_at }
            : task;
        });
      })();
    },
    async listFolders(context, botId) {
      const { scopeKey: key } = contextFor(context);
      return listFolders(
        key,
        botId === undefined
          ? undefined
          : assertSchema(SessionMetadataIdSchema, botId, "Invalid bot ID"),
      );
    },
    async createFolder(context, input, options) {
      const { scopeKey: key } = contextFor(context);
      const fields = assertSchema(
        CreateSessionFolderSchema,
        input,
        "Invalid folder",
      );
      return db
        .transaction(() => {
          const now = new Date().toISOString();
          const folders = listFolders(key, fields.bot_id);
          if (options?.reuseName) {
            const existing = folders.find(({ name }) => name === fields.name);
            if (existing) return existing;
          }
          const last = folders.at(-1);
          const folder = assertSchema(
            SessionFolderSchema,
            {
              ...fields,
              folder_id: Bun.randomUUIDv7(),
              icon: fields.icon ?? "folder",
              sort_order: fields.sort_order ?? (last?.sort_order ?? -1) + 1,
              created_at: now,
              updated_at: now,
            },
            "Invalid folder",
          );
          db.query(
            `INSERT INTO session_folders (scope_key, ${folderFields}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            key,
            folder.folder_id,
            folder.bot_id,
            folder.name,
            folder.icon,
            folder.sort_order,
            folder.created_at,
            folder.updated_at,
          );
          return folder;
        })
        .immediate();
    },
    async updateFolder(context, folderId, input) {
      const { scopeKey: key } = contextFor(context);
      const patch = assertSchema(
        UpdateSessionFolderSchema,
        input,
        "Invalid folder update",
      );
      return db
        .transaction(() => {
          const folder = readFolder(key, folderId);
          return saveFolder(
            key,
            SessionFolderSchema.parse({
              ...folder,
              ...patch,
              updated_at: new Date().toISOString(),
            }),
          );
        })
        .immediate();
    },
    async reorderFolders(context, botId, folderIds) {
      const { scopeKey: key } = contextFor(context);
      const bot = assertSchema(
        SessionMetadataIdSchema,
        botId,
        "Invalid bot ID",
      );
      const ids = assertSchema(
        z.array(SessionMetadataIdSchema),
        folderIds,
        "Invalid folder IDs",
      );
      return db
        .transaction(() => {
          const folders = listFolders(key, bot);
          const byId = new Map(
            folders.map((folder) => [folder.folder_id, folder]),
          );
          const selected = new Set(ids);
          if (selected.size !== ids.length || ids.some((id) => !byId.has(id)))
            throw invalidInput(
              "Folder order must reference distinct folders owned by this bot",
            );
          const now = new Date().toISOString();
          return [
            ...ids,
            ...folders
              .filter((folder) => !selected.has(folder.folder_id))
              .map((folder) => folder.folder_id),
          ].map((id, sort_order) => {
            const folder = byId.get(id);
            if (!folder) fail("not_found", "Session folder not found");
            return folder.sort_order === sort_order
              ? folder
              : saveFolder(key, { ...folder, sort_order, updated_at: now });
          });
        })
        .immediate();
    },
    async deleteFolder(context, folderId) {
      const { scopeKey: key } = contextFor(context);
      db.transaction(() => {
        const folder = readFolder(key, folderId);
        const rows = db
          .query(`SELECT scope_key, task_id, record_json, record_sha256 FROM tasks
          WHERE scope_key = ? AND folder_id = ?`)
          .all(key, folder.folder_id) as TaskRow[];
        for (const row of rows)
          saveTaskRecord(key, { ...verifyTaskRow(row), folder_id: null });
        db.query(
          "DELETE FROM session_folders WHERE scope_key = ? AND folder_id = ?",
        ).run(key, folder.folder_id);
      }).immediate();
    },
    async assignTaskFolder(context, taskId, folderId) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      const folder = assertSchema(
        SessionMetadataIdSchema.nullable(),
        folderId,
        "Invalid folder ID",
      );
      return db
        .transaction(() => {
          const task = { ...readTask(key, taskId), folder_id: folder };
          validateTaskFolder(key, task);
          saveTaskRecord(key, task);
          return task;
        })
        .immediate();
    },
    async resume(context, taskId, expectedRevision, patchInput) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        throw invalidInput("Invalid expected revision");
      const patch = resumePatch(patchInput);
      const inputHash = idemKeyInput(
        patch ? { expectedRevision, patch } : { expectedRevision },
      );
      const snapshot = readTask(key, taskId);
      const payload = {
        change: "status",
        from: snapshot.status,
        to: "running",
        from_revision: snapshot.revision,
        to_revision: snapshot.revision + 1,
        ...(patch?.upstream_package_version
          ? { upstream_package_version: patch.upstream_package_version }
          : {}),
        ...(patch && "specialist_revision" in patch
          ? {
              specialist_revision: {
                from: snapshot.specialist_revision,
                to: patch.specialist_revision ?? null,
              },
            }
          : {}),
      };
      const prepared = preparePayloadArtifact(snapshot.scope, payload);
      const transaction = db.transaction(() => {
        const replay = getIdempotent(
          key,
          parsedContext.request_id,
          "resume",
          taskId,
          inputHash,
        );
        if (replay !== null) return taskFromIdempotency(replay, key, taskId);
        const current = readTask(key, taskId);
        if (current.revision !== expectedRevision)
          fail("stale_revision", "Task revision is stale");
        if (current.status !== "paused")
          fail("invalid_transition", "Only paused tasks can be resumed");
        if (patch?.upstream_package_version) {
          const binding = readBinding(key, taskId);
          if (
            !binding ||
            binding.package_version !== patch.upstream_package_version.from
          )
            fail("conflict", "Upstream runtime version changed before resume");
          const bindingJson = canonicalJson({
            ...binding,
            package_version: patch.upstream_package_version.to,
          });
          db.query(
            "UPDATE session_bindings SET record_json = ?, record_sha256 = ? WHERE scope_key = ? AND task_id = ?",
          ).run(bindingJson, sha256(bindingJson), key, taskId);
        }
        const updated = TaskSchema.parse({
          ...current,
          ...(patch && "specialist_revision" in patch
            ? { specialist_revision: patch.specialist_revision ?? null }
            : {}),
          status: "running",
          revision: current.revision + 1,
        });
        insertArtifactRow(key, prepared.ref);
        saveTaskRecord(key, updated);
        setRunner(key, taskId);
        const event = lifecycleEvent(
          parsedContext,
          updated,
          "task.updated",
          prepared.ref,
        );
        insertEventRecord(key, updated, event, prepared.bytes);
        saveIdempotent(
          key,
          parsedContext.request_id,
          "resume",
          taskId,
          inputHash,
          updated,
        );
        return updated;
      });
      return transaction.immediate();
    },
    async update(context, taskId, expectedRevision, patchInput) {
      return (await applyUpdate(context, taskId, expectedRevision, patchInput))
        .task;
    },
    async startRun(context, taskId, expectedRevision, patch, now) {
      if (!Number.isSafeInteger(now) || now <= 0)
        throw invalidInput("Invalid deadline time");
      if (patch?.status !== "running")
        throw invalidInput("A run start must mark the task running");
      const started = await applyUpdate(
        context,
        taskId,
        expectedRevision,
        patch,
        now,
      );
      if (started.deadline === undefined)
        fail("corrupt_record", "Started task has no deadline");
      return { task: started.task, deadline: started.deadline };
    },
    async cancel(context, taskId) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      const inputHash = idemKeyInput({});
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const snapshot = readTask(key, taskId);
        if (!isCancellable(snapshot.status)) {
          throw new TaskStoreError(
            "invalid_transition",
            "Terminal tasks cannot be cancelled",
          );
        }
        const prepared =
          snapshot.status === "cancelled"
            ? null
            : preparePayloadArtifact(snapshot.scope, {
                change: "status",
                from: snapshot.status,
                to: "cancelled",
                from_revision: snapshot.revision,
                to_revision: snapshot.revision + 1,
              });
        const transaction = db.transaction(() => {
          const replay = getIdempotent(
            key,
            parsedContext.request_id,
            "cancel",
            taskId,
            inputHash,
          );
          if (replay !== null) {
            taskFromIdempotency(replay, key, taskId);
            return "replay";
          }
          const current = readTask(key, taskId);
          if (current.revision !== snapshot.revision) return "retry";
          if (!isCancellable(current.status)) {
            fail("invalid_transition", "Terminal tasks cannot be cancelled");
          }
          const next =
            current.status === "cancelled"
              ? current
              : TaskSchema.parse({
                  ...current,
                  status: "cancelled",
                  revision: current.revision + 1,
                });
          if (current.status !== "cancelled") {
            if (!prepared)
              fail("corrupt_record", "Missing cancellation payload");
            insertArtifactRow(key, prepared.ref);
            saveTaskRecord(key, next);
            clearRunner(key, taskId);
            const event = lifecycleEvent(
              parsedContext,
              next,
              "task.updated",
              prepared.ref,
            );
            insertEventRecord(key, next, event, prepared.bytes);
          }
          saveIdempotent(
            key,
            parsedContext.request_id,
            "cancel",
            taskId,
            inputHash,
            next,
          );
          return "done";
        });
        const result = transaction.immediate();
        if (result === "retry") continue;
        return;
      }
      fail("conflict", "Task changed repeatedly while cancelling");
    },
    async steer(context, taskId, instruction) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      if (
        typeof instruction !== "string" ||
        instruction.trim().length === 0 ||
        Buffer.byteLength(instruction) > MAX_STEER_BYTES
      ) {
        throw invalidInput("Instruction must be non-empty and at most 16 KiB");
      }
      assertNoHostPathLeak(key, instruction);
      const inputHash = idemKeyInput({ instruction });
      const replay = getIdempotent(
        key,
        parsedContext.request_id,
        "steer",
        taskId,
        inputHash,
      );
      if (replay !== null) return;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const snapshot = readTask(key, taskId);
        if (isTerminalTaskStatus(snapshot.status)) {
          fail("invalid_transition", "Terminal tasks cannot be steered");
        }
        const payload = {
          change: "steered",
          instruction,
          task_status: snapshot.status,
          task_revision: snapshot.revision,
        };
        const prepared = preparePayloadArtifact(snapshot.scope, payload);
        const transaction = db.transaction(() => {
          const replay = getIdempotent(
            key,
            parsedContext.request_id,
            "steer",
            taskId,
            inputHash,
          );
          if (replay !== null) return "replay";
          const current = readTask(key, taskId);
          if (current.revision !== snapshot.revision) return "retry";
          if (isTerminalTaskStatus(current.status)) {
            fail("invalid_transition", "Terminal tasks cannot be steered");
          }
          assertNoHostPathLeak(key, instruction);
          insertArtifactRow(key, prepared.ref);
          const event = lifecycleEvent(
            parsedContext,
            current,
            "task.updated",
            prepared.ref,
          );
          insertEventRecord(key, current, event, prepared.bytes);
          saveIdempotent(
            key,
            parsedContext.request_id,
            "steer",
            taskId,
            inputHash,
            null,
          );
          return "done";
        });
        const result = transaction.immediate();
        if (result === "retry") continue;
        return;
      }
      fail("conflict", "Task changed repeatedly while steering");
    },
    async appendEvent(context, taskId, input) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      input = assertSchema(
        appendEventSchema,
        input,
        "Invalid event input",
      ) as AppendEventInput;
      if (
        input.event_type === "task.created" ||
        input.event_type === "task.updated"
      ) {
        throw invalidInput("Lifecycle event types are reserved");
      }
      assertNoHostPathLeak(key, input);
      const versions = assertSchema(
        z.array(VersionRefSchema).min(1),
        input.versions,
        "Invalid event versions",
      );
      if (
        !nonempty.safeParse(input.run_id).success ||
        !nonempty.safeParse(input.producer).success
      ) {
        throw invalidInput("Event run_id and producer must be non-empty");
      }
      const sourceIds = input.source_event_ids ?? [];
      if (
        !Array.isArray(sourceIds) ||
        sourceIds.some((id) => !nonempty.safeParse(id).success)
      ) {
        throw invalidInput("Invalid source event ids");
      }
      const payload =
        input.event_type === "execution.observed"
          ? assertSchema(
              ExecutionObservedPayloadSchema,
              input.payload,
              "Invalid execution.observed payload",
            )
          : input.payload;
      const inputHash = idemKeyInput({
        event_type: input.event_type,
        run_id: input.run_id,
        producer: input.producer,
        versions,
        payload,
        source_event_ids: sourceIds,
        ...(input.usage === undefined ? {} : { usage: input.usage }),
      });
      const snapshot = readTask(key, taskId);
      if (input.event_type === "execution.observed") {
        const observed = payload as z.infer<
          typeof ExecutionObservedPayloadSchema
        >;
        const binding = readBinding(key, taskId);
        if (
          !binding ||
          observed.upstream.runtime !== binding.runtime ||
          observed.upstream.package_version !== binding.package_version ||
          observed.upstream.session_id !== binding.session_id
        ) {
          throw invalidInput(
            "execution.observed does not match the upstream session binding",
          );
        }
        for (const ref of observed.artifacts ?? [])
          assertArtifactOwned(key, ref);
      }
      const prepared = preparePayloadArtifact(snapshot.scope, payload, true);
      const transaction = db.transaction(() => {
        const replay = getIdempotent(
          key,
          parsedContext.request_id,
          "appendEvent",
          taskId,
          inputHash,
        );
        if (replay !== null) {
          const eventId = parseJson(
            replay,
            z.string().min(1),
            "idempotency event result",
          );
          const prior = db
            .query(
              "SELECT scope_key, task_id, event_id, task_seq, record_json, record_sha256, chain_sha256 FROM events WHERE scope_key = ? AND task_id = ? AND event_id = ?",
            )
            .get(key, taskId, eventId) as EventRow | null;
          if (!prior)
            fail("corrupt_record", "Idempotency event does not exist");
          return verifyEventRow(prior, key, taskId);
        }
        const task = readTask(key, taskId);
        if (sourceIds.length > 0) {
          const uniqueSourceIds = [...new Set(sourceIds)];
          const knownIds = new Set<string>();
          for (let offset = 0; offset < uniqueSourceIds.length; offset += 900) {
            const chunk = uniqueSourceIds.slice(offset, offset + 900);
            const placeholders = chunk.map(() => "?").join(", ");
            const rows = db
              .query(
                `SELECT event_id FROM events WHERE scope_key = ? AND task_id = ? AND event_id IN (${placeholders})`,
              )
              .all(key, taskId, ...chunk) as Array<{ event_id: string }>;
            for (const { event_id } of rows) knownIds.add(event_id);
          }
          if (sourceIds.some((id) => !knownIds.has(id))) {
            throw invalidInput("Source event id does not belong to this task");
          }
        }
        if (input.event_type === "execution.observed") {
          const observed = payload as z.infer<
            typeof ExecutionObservedPayloadSchema
          >;
          const binding = readBinding(key, taskId);
          if (
            !binding ||
            observed.upstream.runtime !== binding.runtime ||
            observed.upstream.package_version !== binding.package_version ||
            observed.upstream.session_id !== binding.session_id
          ) {
            throw invalidInput(
              "execution.observed does not match the upstream session binding",
            );
          }
          for (const ref of observed.artifacts ?? [])
            assertArtifactOwned(key, ref);
        }
        assertNoHostPathLeak(key, input);
        insertArtifactRow(key, prepared.ref);
        const tail = verifiedEventTail(key, taskId);
        const event = buildEvent(task, {
          event_type: input.event_type,
          run_id: input.run_id,
          producer: input.producer,
          versions,
          payload: prepared.ref,
          source_event_ids: sourceIds,
          ...(input.usage === undefined ? {} : { usage: input.usage }),
          parent_event_id: tail?.event_id ?? null,
        });
        insertEventRecord(key, task, event, prepared.bytes);
        saveIdempotent(
          key,
          parsedContext.request_id,
          "appendEvent",
          taskId,
          inputHash,
          event.event_id,
        );
        return event;
      });
      return transaction.immediate();
    },
    async bindUpstreamSession(context, taskId, bindingInput) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      const binding = assertSchema(
        bindingSchema,
        bindingInput,
        "Invalid upstream session binding",
      );
      const lexicalBindingPath = path.resolve(binding.session_file);
      const bindingPath = resolveForSafety(binding.session_file);
      if (
        isInsideOrEqual(rootDir, lexicalBindingPath) ||
        isInsideOrEqual(rootDir, bindingPath)
      ) {
        throw invalidInput("Upstream session file cannot be inside task store");
      }
      const inputHash = idemKeyInput(binding);
      const snapshot = readTask(key, taskId);
      const prepared = preparePayloadArtifact(snapshot.scope, {
        change: "upstream_session_bound",
        runtime: binding.runtime,
        package_version: binding.package_version,
        session_id: binding.session_id,
      });
      const transaction = db.transaction(() => {
        const replay = getIdempotent(
          key,
          parsedContext.request_id,
          "bindUpstreamSession",
          taskId,
          inputHash,
        );
        if (replay !== null) return;
        const task = readTask(key, taskId);
        const existing = readBinding(key, taskId);
        if (existing) {
          if (canonicalJson(existing) !== canonicalJson(binding)) {
            fail("conflict", "A different upstream session is already bound");
          }
          assertPublishable(
            key,
            lifecycleEvent(parsedContext, task, "task.updated", prepared.ref),
            prepared.bytes,
          );
          saveIdempotent(
            key,
            parsedContext.request_id,
            "bindUpstreamSession",
            taskId,
            inputHash,
            null,
          );
          return;
        }
        if (isTerminalTaskStatus(task.status)) {
          fail(
            "invalid_transition",
            "Terminal tasks cannot bind an upstream session",
          );
        }
        insertArtifactRow(key, prepared.ref);
        const bindingJson = canonicalJson(binding);
        db.query(
          "INSERT INTO session_bindings (scope_key, task_id, record_json, record_sha256) VALUES (?, ?, ?, ?)",
        ).run(key, taskId, bindingJson, sha256(bindingJson));
        assertTaskHistoryDoesNotContainPaths(
          key,
          task,
          hostPrivatePaths(binding),
        );
        const event = lifecycleEvent(
          parsedContext,
          task,
          "task.updated",
          prepared.ref,
        );
        insertEventRecord(key, task, event, prepared.bytes);
        saveIdempotent(
          key,
          parsedContext.request_id,
          "bindUpstreamSession",
          taskId,
          inputHash,
          null,
        );
      });
      transaction.immediate();
    },
    async upstreamSession(context, taskId) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      readTask(key, taskId);
      return readBinding(key, taskId);
    },
    async recoverInterrupted(context, optionsInput) {
      const { context: parsedContext, scopeKey: key } = contextFor(context);
      if (
        !optionsInput ||
        typeof optionsInput.reason !== "string" ||
        optionsInput.reason.trim().length === 0
      ) {
        throw invalidInput("Recovery reason must be non-empty");
      }
      const tasks = await store.list(parsedContext);
      const recovered: Task[] = [];
      for (const candidate of tasks) {
        if (candidate.status !== "running") continue;
        const runner = readRunner(key, candidate.task_id);
        const shouldRecover = (instance: RunnerRow | null): boolean => {
          if (!instance || !instance.instance_id || instance.closed_at !== null)
            return true;
          if (instance.hostname !== hostname()) return false;
          try {
            process.kill(instance.pid, 0);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ESRCH";
          }
        };
        if (!shouldRecover(runner)) continue;
        const payload = {
          change: "recovered",
          previous_status: "running",
          status: "paused",
          reason: optionsInput.reason,
          interrupted_instance_id: runner?.instance_id ?? null,
          from_revision: candidate.revision,
          to_revision: candidate.revision + 1,
        };
        const prepared = preparePayloadArtifact(candidate.scope, payload);
        const transaction = db.transaction(() => {
          const current = readTask(key, candidate.task_id);
          if (
            current.status !== "running" ||
            current.revision !== candidate.revision
          )
            return null;
          const currentRunner = readRunner(key, candidate.task_id);
          if (
            !shouldRecover(currentRunner) ||
            (currentRunner?.instance_id ?? null) !==
              (runner?.instance_id ?? null)
          ) {
            return null;
          }
          const next = TaskSchema.parse({
            ...current,
            status: "paused",
            revision: current.revision + 1,
          });
          insertArtifactRow(key, prepared.ref);
          saveTaskRecord(key, next);
          clearRunner(key, current.task_id);
          const event = lifecycleEvent(
            parsedContext,
            next,
            "task.updated",
            prepared.ref,
          );
          insertEventRecord(key, next, event, prepared.bytes);
          return next;
        });
        const result = transaction.immediate();
        if (result) recovered.push(result);
      }
      return recovered;
    },
    async *events(context, taskId, afterEventId) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      const snapshot = db.transaction(() => {
        readTask(key, taskId);
        const events = verifiedEvents(key, taskId);
        const binding = readBinding(key, taskId);
        const paths = privateNeedles(key);
        for (const event of events) {
          if (containsHostPrivateText(canonicalJson(event), paths)) {
            fail("corrupt_record", "Event history contains host-private data");
          }
          if (
            !binding ||
            event.event_type !== "task.updated" ||
            event.producer !== "mars.tasks"
          ) {
            continue;
          }
          const text = new TextDecoder().decode(
            readArtifactBytes(key, event.payload),
          );
          let payload: unknown;
          try {
            payload = JSON.parse(text);
          } catch {
            fail("corrupt_record", "Corrupt task.updated payload");
          }
          if (
            containsForbiddenHostPrivateKey(payload) ||
            containsHostPrivateText(text, paths)
          ) {
            fail("corrupt_record", "Event history contains host-private data");
          }
        }
        let offset = 0;
        if (afterEventId !== undefined) {
          const index = events.findIndex(
            (event) => event.event_id === afterEventId,
          );
          if (index < 0) fail("unknown_cursor", "Unknown event cursor");
          offset = index + 1;
        }
        return events.slice(offset);
      })();
      for (const event of snapshot) yield event;
    },
    async reserveBudget(context, taskId, holdKey, amount) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      assertHold(holdKey, amount);
      const transaction = db.transaction(() => {
        const task = readTask(key, taskId);
        const held = holdRow(key, taskId, holdKey);
        const next = {
          tokens: Math.max(held?.tokens ?? 0, Math.ceil(amount.tokens)),
          usd: Math.max(held?.usd ?? 0, amount.usd),
        };
        // Every successful reservation reopens a settled hold, including one
        // the hold already covers: its next settle sets the hold again.
        db.query(
          "DELETE FROM budget_settlements WHERE scope_key = ? AND task_id = ? AND hold_key = ?",
        ).run(key, taskId, holdKey);
        if (held && next.tokens === held.tokens && next.usd === held.usd)
          return;
        const others = sumHolds(key, taskId, holdKey);
        if (
          others.tokens + next.tokens > task.budget.max_tokens ||
          exceedsUsd(others.usd + next.usd, task.budget.max_usd)
        )
          fail("budget_exceeded", "Task budget is fully committed");
        writeHold(key, taskId, holdKey, next);
      });
      transaction.immediate();
    },
    async settleBudget(context, taskId, holdKey, spent) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      assertHold(holdKey, spent);
      const transaction = db.transaction(() => {
        readTask(key, taskId);
        const amount = { tokens: Math.ceil(spent.tokens), usd: spent.usd };
        const settled = db
          .query(
            "SELECT 1 FROM budget_settlements WHERE scope_key = ? AND task_id = ? AND hold_key = ?",
          )
          .get(key, taskId, holdKey);
        if (settled) {
          const held = holdRow(key, taskId, holdKey);
          if (held && held.tokens >= amount.tokens && held.usd >= amount.usd)
            return;
          writeHold(key, taskId, holdKey, {
            tokens: Math.max(held?.tokens ?? 0, amount.tokens),
            usd: Math.max(held?.usd ?? 0, amount.usd),
          });
          return;
        }
        if (
          !holdRow(key, taskId, holdKey) &&
          amount.tokens === 0 &&
          amount.usd === 0
        )
          return;
        writeHold(key, taskId, holdKey, amount);
        db.query(
          "INSERT INTO budget_settlements (scope_key, task_id, hold_key, settled_at) VALUES (?, ?, ?, ?)",
        ).run(key, taskId, holdKey, new Date().toISOString());
      });
      transaction.immediate();
    },
    async unsettledBudgetHolds(context, holdKey) {
      const { scopeKey: key } = contextFor(context);
      if (typeof holdKey !== "string" || !BUDGET_HOLD_KEY_PATTERN.test(holdKey))
        throw invalidInput("Invalid budget hold");
      const rows = db
        .query(
          `SELECT h.task_id AS task_id FROM budget_holds h
           WHERE h.scope_key = ? AND h.hold_key = ? AND NOT EXISTS (
             SELECT 1 FROM budget_settlements s
             WHERE s.scope_key = h.scope_key AND s.task_id = h.task_id AND s.hold_key = h.hold_key)
           ORDER BY h.task_id`,
        )
        .all(key, holdKey) as { task_id: string }[];
      return rows.map((row) => row.task_id);
    },
    async recordBudget(context, taskId, holdKey, amount) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      assertHold(holdKey, amount);
      const transaction = db.transaction(() => {
        readTask(key, taskId);
        writeHold(key, taskId, holdKey, {
          tokens: Math.ceil(amount.tokens),
          usd: amount.usd,
        });
      });
      transaction.immediate();
    },
    async budgetCommitted(context, taskId, excludeKey) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      readTask(key, taskId);
      return sumHolds(key, taskId, excludeKey ?? "");
    },
    async acquireSlot(context, taskId, slotKey, lease) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      if (
        typeof slotKey !== "string" ||
        !BUDGET_HOLD_KEY_PATTERN.test(slotKey) ||
        !lease ||
        !Number.isFinite(lease.now) ||
        !Number.isFinite(lease.expiresAt) ||
        lease.expiresAt <= lease.now
      )
        throw invalidInput("Invalid concurrency slot");
      const transaction = db.transaction((): boolean => {
        const task = readTask(key, taskId);
        db.query(
          "DELETE FROM concurrency_slots WHERE scope_key = ? AND task_id = ? AND expires_at <= ?",
        ).run(key, taskId, lease.now);
        const renewed = db
          .query(
            "UPDATE concurrency_slots SET expires_at = ? WHERE scope_key = ? AND task_id = ? AND slot_key = ?",
          )
          .run(lease.expiresAt, key, taskId, slotKey);
        if (renewed.changes === 1) return true;
        const held = db
          .query(
            "SELECT COUNT(*) AS count FROM concurrency_slots WHERE scope_key = ? AND task_id = ?",
          )
          .get(key, taskId) as { count: number };
        if (held.count + 1 > task.budget.max_concurrency - 1) return false;
        db.query(
          "INSERT INTO concurrency_slots (scope_key, task_id, slot_key, expires_at) VALUES (?, ?, ?, ?)",
        ).run(key, taskId, slotKey, lease.expiresAt);
        return true;
      });
      return transaction.immediate();
    },
    async releaseSlot(context, taskId, slotKey) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      db.query(
        "DELETE FROM concurrency_slots WHERE scope_key = ? AND task_id = ? AND slot_key = ?",
      ).run(key, taskId, slotKey);
    },
    async fixDeadline(context, taskId, now) {
      const { scopeKey: key } = contextFor(context);
      assertTaskId(taskId);
      if (!Number.isSafeInteger(now) || now <= 0)
        throw invalidInput("Invalid deadline time");
      const transaction = db.transaction((): number => {
        const task = readTask(key, taskId);
        return insertDeadline(key, taskId, now + task.budget.max_duration_ms);
      });
      return transaction.immediate();
    },
    async close() {
      if (closed) return;
      const transaction = db.transaction(() => {
        db.query(
          "UPDATE instances SET closed_at = ? WHERE instance_id = ?",
        ).run(new Date().toISOString(), instanceId);
      });
      transaction.immediate();
      closed = true;
      db.close();
    },
  };
  return store;
}
