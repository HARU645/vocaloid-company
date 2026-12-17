// Codex 일꾼의 잠금 설정. 새 대화와 이어 하기에 똑같이 쓴다. 이어 할 때 빠뜨린 값은 풀린다(실측).
import type { Grants } from "../../types.js";
import type { JobRecord } from "../job-store.js";
import type { ThreadResponse, ThreadSettings } from "./protocol.js";

export function threadSettings(job: JobRecord, model: string, grants: Grants): ThreadSettings {
  return {
    cwd: job.cwd,
    model,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
    config: {
      web_search: "disabled",
      features: { plugins: false, apps: false },
      sandbox_workspace_write: {
        network_access: false,
        writable_roots: grants.folders.filter((f) => f.access === "write").map((f) => f.path),
        exclude_tmpdir_env_var: false,
        exclude_slash_tmp: false,
      },
    },
    ...(job.systemPrompt ? { developerInstructions: job.systemPrompt } : {}),
  };
}

function sameRoots(requested: string[], actual: string[] | undefined): boolean {
  if (!Array.isArray(actual) || !actual.every((path) => typeof path === "string")) return false;
  const key = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
  const expected = new Set(requested.map(key));
  const applied = new Set(actual.map(key));
  return expected.size === applied.size && [...expected].every((path) => applied.has(path));
}

/** 응답에 적힌 실제 값이 요청과 다르면 무엇이 다른지. 다르면 턴을 시작하지 않는다. */
export function lockdownMismatch(
  requested: ThreadSettings,
  applied: ThreadResponse,
): string | null {
  const mismatch = (field: string) =>
    `Codex가 요청한 설정(${field})을 적용하지 않아 시작하지 않았습니다. CLI 버전과 일꾼 설정을 확인하세요.`;
  if (applied?.approvalPolicy !== requested.approvalPolicy) return mismatch("approvalPolicy");
  if (applied.approvalsReviewer !== requested.approvalsReviewer)
    return mismatch("approvalsReviewer");
  if (applied.sandbox?.type !== "workspaceWrite") return mismatch("sandbox.type");
  if (applied.sandbox.networkAccess !== false) return mismatch("sandbox.networkAccess");
  if (
    !sameRoots(
      requested.config.sandbox_workspace_write.writable_roots,
      applied.sandbox.writableRoots,
    )
  ) {
    return mismatch("sandbox.writableRoots");
  }
  if (applied.model !== requested.model) return mismatch("model");
  return null;
}
