// 서버의 승인 요청을 공통 형식으로 바꾸고, 지휘자의 결정을 서버가 아는 답으로 바꾼다.
import type { ApprovalRequest, Refusal } from "../../types.js";
import type { ApprovalDecision } from "../driver.js";
import { type ApprovalReply, commandParams, type FileChange, fileParams } from "./protocol.js";

export function changedFiles(changes: readonly FileChange[]): ApprovalRequest["files"] {
  const files: ApprovalRequest["files"] = [];
  for (const { path, kind } of changes) {
    if (kind.type === "update" && kind.move_path) {
      files.push({ path, change: "delete" }, { path: kind.move_path, change: "add" });
    } else {
      const change = kind.type === "add" || kind.type === "delete" ? kind.type : "update";
      files.push({ path, change });
    }
  }
  return files;
}

/** 모르는 메서드는 null, 내용이 불분명하거나 세션 권한을 요구하면 거절한다. */
export function reviewApproval(
  method: string,
  params: unknown,
  filesOf: (itemId: string) => readonly FileChange[],
): ApprovalRequest | Refusal | null {
  const refuse = (reason: string): Refusal => ({ kind: "other", target: method, reason });
  const rootReason = "grantRoot는 폴더 쓰기 권한이 세션에 남을 수 있어 거절했습니다.";
  if (method === "item/commandExecution/requestApproval") {
    const p = commandParams.safeParse(params).data;
    if (p?.grantRoot != null) return refuse(rootReason);
    const host = p?.networkApprovalContext?.host;
    if (!p || (!p.command?.trim() && !host?.trim()))
      return refuse("명령과 접속 호스트를 확인할 수 없어 거절했습니다.");
    return {
      kind: "command",
      command: p.command ?? null,
      cwd: p.cwd ?? null,
      files: [],
      host: host ?? null,
      reason: p.reason ?? null,
    };
  }
  if (method === "item/fileChange/requestApproval") {
    const p = fileParams.safeParse(params).data;
    if (p?.grantRoot != null) return refuse(rootReason);
    const files = p ? changedFiles(filesOf(p.itemId)) : [];
    if (!files.length) return refuse("변경할 파일 경로를 확인할 수 없어 거절했습니다.");
    return {
      kind: "file_change",
      command: null,
      cwd: null,
      files,
      host: null,
      reason: p?.reason ?? null,
    };
  }
  return null;
}

export function toApprovalRequest(
  method: string,
  params: unknown,
  filesOf: (itemId: string) => readonly FileChange[],
): ApprovalRequest | null {
  const review = reviewApproval(method, params, filesOf);
  return review && "files" in review ? review : null;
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
