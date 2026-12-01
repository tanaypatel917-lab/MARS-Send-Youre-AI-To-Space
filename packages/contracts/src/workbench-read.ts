import { z } from "zod";
import { HostCheckSummarySchema } from "./verification";

const count = z.number().int().nonnegative();
const id = z.string().min(1).max(256);
export const VERIFICATION_SANDBOX_SETUP =
  "Use Project → Set Up Verification Sandbox…";
export const WorkbenchUsageSchema = z
  .object({
    input_tokens: count,
    output_tokens: count,
    cost_usd: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export const WorkbenchGraphSchema = z
  .object({
    state: z.enum([
      "not_built",
      "building",
      "ready",
      "stale",
      "unavailable",
      "failed",
    ]),
    revision: id.nullable(),
    built_at: z.string().datetime().nullable(),
    isolation: z.enum(["process_env", "os_wrapper"]).nullable(),
  })
  .strict();
export const WorkbenchVaultSchema = z
  .object({
    pending_proposals: count,
    last_export_at: z.string().datetime().nullable(),
  })
  .strict();
export const WorkbenchProviderSchema = z
  .object({
    id,
    kind: z.enum(["local", "omniroute", "direct"]),
    health: z.enum(["unknown", "available", "unavailable"]),
    catalog_stale: z.boolean(),
    policy_owner: z.literal("mars"),
  })
  .strict();
export const WorkbenchPaidModelSchema = z
  .object({
    model_id: id,
    provider_id: id,
    input_per_million_usd: z.number().finite().nonnegative().nullable(),
    output_per_million_usd: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export const WorkbenchDescribeFields = {
  verification_readiness: z
    .object({
      status: z.enum(["ready", "unavailable"]),
      reason: z.string().min(1).max(1024),
      setup: z.string().min(1).max(1024).optional(),
    })
    .strict()
    .optional(),
  connectors: z.array(z.never()).max(0).optional(),
  image: z
    .object({ digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
    .strict()
    .nullable()
    .optional(),
  conventions: z
    .object({ instructions: count, hooks: count, commands: count })
    .strict()
    .optional(),
  policy: z
    .object({ allow_paid: z.boolean(), allow_screen_capture: z.boolean() })
    .strict()
    .optional(),
  graph: WorkbenchGraphSchema.nullable().optional(),
  vault: WorkbenchVaultSchema.nullable().optional(),
  providers: z.array(WorkbenchProviderSchema).max(1000).optional(),
  /** Credential-free, host-configured token rates for explicit paid-model consent. */
  paid_models: z.array(WorkbenchPaidModelSchema).max(1000).optional(),
  /** Host-defined checks a client may select at Start, by id only. */
  checks: z.array(HostCheckSummarySchema).max(64).optional(),
};
export const WorkbenchInspectFields = {
  /** Bounded, read-only launch provenance and revision-fenced code relationships. */
  context_map: z
    .object({
      memory: z
        .object({
          revision: count,
          text: z.string().max(16_384),
          omitted_entries: count,
        })
        .strict()
        .nullable(),
      graph: z
        .object({
          state: z.enum(["ready", "not_built", "stale", "unavailable"]),
          revision: z.string().max(1024).nullable(),
          nodes: z
            .array(
              z
                .object({
                  id: z.string().max(512),
                  label: z.string().max(512),
                  kind: z.enum(["file", "symbol", "other"]),
                  source_file: z.string().max(1024).nullable(),
                })
                .strict(),
            )
            .max(180),
          edges: z
            .array(
              z
                .object({
                  source: z.string().max(512),
                  target: z.string().max(512),
                  relation: z.string().max(64),
                  confidence: z.enum(["EXTRACTED", "INFERRED", "AMBIGUOUS"]),
                })
                .strict(),
            )
            .max(360),
          truncated: z.boolean(),
        })
        .strict(),
    })
    .strict()
    .nullable()
    .optional(),
  model_tier: z.enum(["free", "paid", "local"]).nullable().optional(),
  usage_totals: WorkbenchUsageSchema.optional(),
  pinned: z
    .array(
      z
        .object({
          path: z.string().min(1).max(4096),
          bytes: count,
          trust: z.literal("untrusted"),
        })
        .strict(),
    )
    .max(1000)
    .optional(),
  context_rows: z
    .array(
      z
        .object({
          source: z.string().min(1).max(256),
          tokens: count.nullable(),
          cost_usd: z.number().finite().nonnegative().nullable(),
          remedy: z.string().min(1).max(1024),
        })
        .strict(),
    )
    .max(1000)
    .optional(),
};
export const MAX_JOURNAL_ENTRY_IDS = 100;
export const JournalEntryIdsSchema = z.array(id).max(MAX_JOURNAL_ENTRY_IDS);
export const JournalResultSchema = z
  .array(
    z
      .object({
        entry_id: id,
        kind: z.enum([
          "user",
          "assistant",
          "reasoning",
          "tool_result",
          "compaction",
          "not_found",
        ]),
        text: z.string().max(128 * 1024),
        usage: WorkbenchUsageSchema.optional(),
      })
      .strict(),
  )
  .max(MAX_JOURNAL_ENTRY_IDS * 2);
export type JournalResult = z.infer<typeof JournalResultSchema>;
