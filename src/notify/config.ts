// 알림 설정 파일 읽기. 웹훅 주소는 비밀이라 오류 문구에 넣지 않는다.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { JobNotice } from "../engine/types.js";

export const NOTIFY_EVENTS = ["done", "failed", "needs_permission", "stalled"] as const;
const WEBHOOK = /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//;

const schema = z.object({
  discord_webhook_url: z
    .string()
    .regex(WEBHOOK, "discord_webhook_url은 https://discord.com/api/webhooks/로 시작해야 합니다")
    .optional(),
  toast: z.boolean().default(true),
  events: z.array(z.enum(NOTIFY_EVENTS)).default([...NOTIFY_EVENTS]),
  quiet_under_seconds: z.number().min(0).default(120),
  seen_grace_seconds: z.number().min(0).max(600).default(90),
  group_batches: z.boolean().default(true),
});

export interface NotifyConfig {
  discordWebhookUrl: string | null;
  toast: boolean;
  events: ReadonlySet<JobNotice["event"]>;
  quietUnderMs: number;
  /** 승인 요청과 끝난 일을 이만큼 기다렸다가 지휘자가 처리하지 않았을 때만 보낸다 */
  seenGraceMs: number;
  groupBatches: boolean;
}

export type ConfigRead =
  { kind: "missing" } | { kind: "invalid"; reason: string } | { kind: "ok"; config: NotifyConfig };

export function notifyConfigPath(home: string): string {
  return join(home, "notify.json");
}

export async function readNotifyConfig(home: string): Promise<ConfigRead> {
  const path = notifyConfigPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", reason: `notify.json을 읽지 못했습니다(${(error as Error).name})` };
  }
  let raw: unknown;
  try {
    // 메모장이 붙이는 BOM을 받아 준다.
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { kind: "invalid", reason: `notify.json이 JSON 형식이 아닙니다` };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // zod 문구에는 받은 값이 들어갈 수 있어 칸 이름과 우리 문구만 쓴다.
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "(전체)");
    return {
      kind: "invalid",
      reason: `notify.json의 ${[...new Set(fields)].join(", ")} 값이 맞지 않습니다`,
    };
  }
  const value = parsed.data;
  return {
    kind: "ok",
    config: {
      discordWebhookUrl: value.discord_webhook_url ?? null,
      toast: value.toast,
      events: new Set(value.events),
      quietUnderMs: value.quiet_under_seconds * 1000,
      seenGraceMs: value.seen_grace_seconds * 1000,
      groupBatches: value.group_batches,
    },
  };
}
