import {
  ASSISTANT_CHANNEL,
  ASSISTANT_DELTA_CHANNEL,
  ASSISTANT_SETUP_CHANNEL,
  type AssistantApi,
  type AssistantDelta,
  type AssistantRequest,
  type AssistantResult,
  DeltaSchema,
} from "../shared/assistant";
import { WORKBENCH_CHANGED } from "../shared/desktop-model";
import type { SetupSummary } from "../shared/setup";

export function createAssistantPreloadApi(ipc: {
  invoke(channel: string, payload?: AssistantRequest): Promise<unknown>;
  on(
    channel: string,
    listener: (event: unknown, payload: unknown) => void,
  ): void;
  removeListener(
    channel: string,
    listener: (event: unknown, payload: unknown) => void,
  ): void;
}): AssistantApi {
  return Object.freeze({
    onDelta: (listener: (delta: AssistantDelta) => void) => {
      const receive = (_event: unknown, payload: unknown) => {
        const delta = DeltaSchema.safeParse(payload);
        if (delta.success) listener(delta.data);
      };
      ipc.on(ASSISTANT_DELTA_CHANNEL, receive);
      return () => {
        ipc.removeListener(ASSISTANT_DELTA_CHANNEL, receive);
      };
    },
    onWorkbenchChanged: (refresh: () => void) => {
      ipc.on(WORKBENCH_CHANGED, () => refresh());
    },
    request: (payload: AssistantRequest) =>
      ipc.invoke(ASSISTANT_CHANNEL, payload) as Promise<AssistantResult>,
    setup: () =>
      ipc.invoke(ASSISTANT_SETUP_CHANNEL) as Promise<SetupSummary | undefined>,
  });
}
