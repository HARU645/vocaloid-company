// codex app-server가 주고받는 메시지 중 쓰는 칸만 적은 형식. codex-cli 0.177.4에서 확인했다(docs/m9-measured/codex.md).
// 전체 형식은 `codex app-server generate-ts`로 볼 수 있다. 모르는 칸이 늘어도 깨지지 않게 선택 칸으로 둔다.

import { z } from "zod";
import type { TokenUsage } from "../../types.js";
import { parseEvent } from "../driver.js";

const count = z.int().nonnegative();
const usageEvent = z.object({
  method: z.literal("thread/tokenUsage/updated"),
  params: z.object({
    threadId: z.string().min(1),
    tokenUsage: z.object({
      total: z.object({
        inputTokens: count,
        cachedInputTokens: count.default(0),
        cacheWriteInputTokens: count.default(0),
        outputTokens: count,
      }),
    }),
  }),
});

export function createUsageReader(): (line: string) => TokenUsage | null {
  // 재개와 중단 때 같은 누계가 다시 온다. 스레드마다 마지막으로 본 값만 기억한다.
  const previous = new Map<string, TokenUsage>();
  return (line) => {
    const event = usageEvent.safeParse(parseEvent(line)).data;
    if (!event) return null;
    const {
      threadId,
      tokenUsage: { total },
    } = event.params;
    if (total.cachedInputTokens > total.inputTokens) return null;
    const current = {
      input: total.inputTokens - total.cachedInputTokens,
      cacheRead: total.cachedInputTokens,
      cacheWrite: total.cacheWriteInputTokens,
      output: total.outputTokens,
    };
    const before = previous.get(threadId);
    previous.set(threadId, current);
    if (!before) return current;
    const delta = {
      input: current.input - before.input,
      cacheRead: current.cacheRead - before.cacheRead,
      cacheWrite: current.cacheWrite - before.cacheWrite,
      output: current.output - before.output,
    };
    const changes = Object.values(delta);
    if (changes.some((value) => value < 0)) return current;
    return changes.every((value) => value === 0) ? null : delta;
  };
}

export const rpcMessage = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
export type RpcId = NonNullable<z.infer<typeof rpcMessage>["id"]>;

export interface ThreadSettings {
  cwd: string;
  model: string;
  approvalPolicy: "on-request";
  approvalsReviewer: "user";
  sandbox: "workspace-write";
  config: {
    web_search: "disabled";
    features: { plugins: false; apps: false };
    sandbox_workspace_write: {
      network_access: false;
      writable_roots: string[];
      exclude_tmpdir_env_var: false;
      exclude_slash_tmp: false;
    };
  };
  developerInstructions?: string;
}

/** thread/start와 thread/resume의 응답. 실제로 적용된 값이 들어 있다 */
export const threadResponse = z.object({
  thread: z.object({ id: z.string().min(1) }),
  model: z.string(),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.string(),
  sandbox: z.object({
    type: z.string(),
    writableRoots: z.array(z.string()).optional(),
    networkAccess: z.unknown().optional(),
  }),
});
export type ThreadResponse = z.infer<typeof threadResponse>;

export interface TurnStartParams {
  threadId: string;
  input: { type: "text"; text: string; text_elements: [] }[];
  model: string;
  effort?: string;
}

export const modelList = z.object({
  data: z.array(z.object({ model: z.string(), isDefault: z.boolean() })),
});
export const turnStart = z.object({ turn: z.object({ id: z.string().min(1) }) });

export const itemEvent = z.object({
  threadId: z.string(),
  item: z.looseObject({ type: z.string() }),
});
export const agentMessage = z.object({
  type: z.literal("agentMessage"),
  text: z.string(),
  phase: z.string().nullish(),
});
export const turnCompleted = z.object({
  threadId: z.string(),
  turn: z.object({
    id: z.string(),
    status: z.string(),
    items: z.array(z.unknown()).default([]),
    error: z.object({ message: z.string(), codexErrorInfo: z.unknown().optional() }).nullish(),
  }),
});
export type Turn = z.infer<typeof turnCompleted>["turn"];

const path = z.string().refine((value) => value.trim().length > 0);
const fileChange = z.object({
  path,
  kind: z.object({
    type: z.string().catch("update"),
    move_path: path.nullish(),
  }),
});
export type FileChange = z.infer<typeof fileChange>;
export const fileChanges = z.array(fileChange);

export const commandParams = z.object({
  command: z.string().nullish(),
  cwd: z.string().nullish(),
  reason: z.string().nullish(),
  networkApprovalContext: z.object({ host: z.string().nullish() }).nullish(),
  grantRoot: z.string().nullish(),
});
export const fileParams = z.object({
  itemId: z.string(),
  reason: z.string().nullish(),
  grantRoot: z.string().nullish(),
});

export interface ApprovalReply {
  decision: "accept" | "decline" | "cancel";
}
