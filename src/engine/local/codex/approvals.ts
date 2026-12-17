// 서버의 승인 요청을 공통 형식으로 바꾸고, 지휘자의 결정을 서버가 아는 답으로 바꾼다.

import { z } from "zod";
import type { ApprovalRequest } from "../../types.js";
import type { ApprovalDecision } from "../driver.js";
import type { ApprovalReply, FileChange } from "./protocol.js";

const commandParams = z.object({
  command: z.string().nullish(),
  cwd: z.string().nullish(),
  reason: z.string().nullish(),
  networkApprovalContext: z.object({ host: z.string() }).nullish(),
});
const fileParams = z.object({ itemId: z.string(), reason: z.string().nullish() });

/** 모르는 요청이면 null. filesOf는 같은 itemId로 먼저 온 fileChange의 파일 목록이다(요청에는 경로가 없다). */
export function toApprovalRequest(
  method: string,
  params: unknown,
  filesOf: (itemId: string) => readonly FileChange[],
): ApprovalRequest | null {
  if (method === "item/commandExecution/requestApproval") {
    const p = commandParams.safeParse(params).data;
    if (!p) return null;
    return {
      kind: "command",
      command: p.command ?? null,
      cwd: p.cwd ?? null,
      files: [],
      host: p.networkApprovalContext?.host ?? null,
      reason: p.reason ?? null,
    };
  }
  if (method === "item/fileChange/requestApproval") {
    const p = fileParams.safeParse(params).data;
    if (!p) return null;
    return {
      kind: "file_change",
      command: null,
      cwd: null,
      files: filesOf(p.itemId).map(({ path, kind }) => ({ path, change: kind.type })),
      host: null,
      reason: p.reason ?? null,
    };
  }
  return null;
}

export function toReply(decision: ApprovalDecision): ApprovalReply {
  switch (decision.decision) {
    case "allow":
      return { decision: "accept" };
    case "deny":
      return { decision: "decline" };
    case "aborted":
      return { decision: "cancel" };
  }
}
