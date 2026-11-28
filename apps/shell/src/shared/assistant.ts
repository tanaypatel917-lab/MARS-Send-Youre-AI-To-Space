import { z } from "zod";
import { ActionSchema } from "../gen-ui/registry";
import type { ModelHealth, SetupSummary } from "./setup";

export const ASSISTANT_CHANNEL = "mars-shell:assistant";
export const ASSISTANT_SETUP_CHANNEL = "mars-shell:assistant-setup";
export const ASSISTANT_DELTA_CHANNEL = "mars-shell:assistant-delta";
export const DeltaSchema = z
  .object({ turnId: z.string().uuid(), text: z.string().max(32000) })
  .strict();
export type AssistantDelta = z.infer<typeof DeltaSchema>;
const InteractionSchema = z
  .object({
    messageIndex: z.number().int().min(0).max(99),
    action: ActionSchema,
  })
  .strict();
export const AssistantMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(32_000),
    interaction: InteractionSchema.optional(),
  })
  .strict();
export const AssistantSessionSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().max(100),
    messages: z.array(AssistantMessageSchema).max(100),
  })
  .strict();
export type AssistantSession = z.infer<typeof AssistantSessionSchema>;
const turn = {
  workspace: z.string().regex(/^[a-f0-9]{64}$/),
  seenMessages: z.number().int().min(0).max(100),
  id: z.string().uuid(),
  turnId: z.string().uuid().optional(),
  consent: z.literal(true),
};
export const AssistantRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("load") }).strict(),
  z.object({ action: z.literal("settings") }).strict(),
  z
    .object({
      action: z.literal("send"),
      ...turn,
      text: z.string().trim().min(1).max(8000),
    })
    .strict(),
  z
    .object({
      action: z.literal("interact"),
      ...turn,
      interaction: InteractionSchema,
    })
    .strict(),
]);
export type AssistantRequest = z.infer<typeof AssistantRequestSchema>;
export type AssistantResult =
  | {
      ok: true;
      workspace: string;
      sessions: AssistantSession[];
      configured: boolean;
      canConfigure: boolean;
      health?: ModelHealth;
      setup?: SetupSummary;
    }
  | {
      ok: false;
      error: string;
      reloadHistory?: boolean;
      health?: ModelHealth;
      setup?: SetupSummary;
    };
export type AssistantApi = {
  onDelta?(listener: (delta: AssistantDelta) => void): () => void;
  onWorkbenchChanged?(refresh: () => void): void;
  request(payload: AssistantRequest): Promise<AssistantResult>;
  /** The local setup journal summary, read without Chat history. */
  setup?(): Promise<SetupSummary | undefined>;
};
