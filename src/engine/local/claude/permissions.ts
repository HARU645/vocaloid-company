// Claude의 도구 호출을 허용할지 정한다. 규칙은 judgeTool 하나에 두고 훅과 콜백이 함께 쓴다.
// 콜백만 쓰면 내장 허용 사이트와 settings의 허용 규칙이 빠져나간다(실측).

import { isAbsolute, join, relative, sep } from "node:path";
import type { CanUseTool, HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { sensitiveReason } from "../../../approval/sensitive-folders.js";
import { isInside } from "../../../paths.js";
import type { Grants, Refusal } from "../../types.js";
import { absolute, checkedTarget, globFolders, physicalParent } from "./file-paths.js";

export interface PermissionScope {
  /** 실제 경로 */
  cwd: string;
  grants: Grants;
  /** CLAUDE_CONFIG_DIR의 실제 경로 */
  configDir: string;
  /** 이 일의 대화 ID. claude가 긴 도구 결과를 설정 폴더의 이 이름 아래에 두고 다시 읽는다 */
  conversationId: string;
  /** 로그인 정보 폴더를 찾을 사용자 폴더. 생략하면 이 PC의 홈 */
  userHome?: string;
}

export interface ToolCall {
  /** 훅과 콜백이 주는 이름. 서브에이전트는 Task가 아니라 Agent로 온다(실측) */
  cwd?: string;
  tool: string;
  input: Record<string, unknown>;
}

/** reason은 일꾼이 읽는 글이다 */
export type Verdict = { allow: true } | { allow: false; reason: string; refusal: Refusal };

const reads = new Set(["Read", "Glob", "Grep"]);
const writes = new Set(["Write", "Edit", "NotebookEdit"]);

function deny(refusal: Refusal, why: string): Extract<Verdict, { allow: false }> {
  return {
    allow: false,
    refusal,
    reason: `${why} 거절했습니다. 허용된 방법으로 계속하고 마지막 답변에 못 한 일을 적으세요.`,
  };
}

function canRead(target: string, scope: PermissionScope, source: string): boolean {
  const { configDir, conversationId, grants, userHome } = scope;
  if (isInside(configDir, target)) {
    const projects = join(configDir, "projects");
    if (!isInside(projects, target)) return false;
    const [project, id] = relative(projects, target).split(sep);
    return (
      !!project &&
      !!id &&
      (sep === "\\" ? id.toLowerCase() === conversationId.toLowerCase() : id === conversationId)
    );
  }
  return (
    !grants.domains.length &&
    sensitiveReason(target, userHome) === null &&
    (source === target || sensitiveReason(source, userHome) === null)
  );
}

function checkTarget(
  kind: "read" | "write",
  target: string,
  scope: PermissionScope,
  source = target,
): Verdict {
  const inside =
    isInside(scope.cwd, target) ||
    scope.grants.folders.some(
      (f) => (kind === "read" || f.access === "write") && isInside(f.path, target),
    );
  if (inside || (kind === "read" && canRead(target, scope, source))) return { allow: true };
  return deny(
    { kind, target },
    kind === "read" ? "읽기 권한이 없는 경로라" : "쓰기 권한이 없는 경로라",
  );
}

function pathOf({ tool, input }: ToolCall): unknown {
  if (tool === "Glob" || tool === "Grep") return input.path === undefined ? "." : input.path;
  return tool === "NotebookEdit" ? input.notebook_path : input.file_path;
}

async function judgeFile(call: ToolCall, scope: PermissionScope): Promise<Verdict> {
  const kind = writes.has(call.tool) ? "write" : "read";
  const path = pathOf(call);
  if (typeof path !== "string") return deny({ kind, target: call.tool }, "경로가 올바르지 않아");
  const cwd = call.cwd ?? scope.cwd;
  const base = absolute(path, scope, cwd);
  const folders: string[] = [];
  if (call.tool === "Glob") {
    const pattern = call.input.pattern;
    if (typeof pattern !== "string" || !pattern)
      return deny({ kind, target: base }, "검색 패턴이 올바르지 않아");
    folders.push(...globFolders(pattern));
  }
  // UNC가 섞인 갈래도 파일 시스템을 읽기 전에 전부 검사한다.
  const searches = folders.map((folder) => ({ folder, path: absolute(folder, scope, base) }));
  const physical = await physicalParent(path, scope, cwd);
  if (physical) {
    const checked = checkTarget(kind, physical, scope, base);
    if (!checked.allow) return checked;
  }
  const target = await checkedTarget(base, scope);
  const verdict = checkTarget(kind, target, scope, base);
  if (!verdict.allow) return verdict;
  for (const search of searches) {
    const candidates = new Set([search.path]);
    const physical = await physicalParent(search.folder, scope, target);
    if (physical) candidates.add(physical);
    if (!isAbsolute(search.folder) && target !== base)
      candidates.add(absolute(search.folder, scope, target));
    for (const candidate of candidates) {
      const checked = checkTarget("read", await checkedTarget(candidate, scope), scope, candidate);
      if (!checked.allow) return checked;
    }
  }
  return verdict;
}

function web(input: ToolCall["input"], scope: PermissionScope): Verdict {
  const url = typeof input.url === "string" ? URL.parse(input.url) : null;
  const hostname = url?.hostname.replace(/\.$/, "");
  if (
    url &&
    ["http:", "https:"].includes(url.protocol) &&
    scope.grants.domains.some((domain) => domain.toLowerCase() === hostname)
  )
    return { allow: true };
  return deny(
    { kind: "network", target: hostname || "WebFetch" },
    "허용된 도메인의 HTTP 또는 HTTPS 주소가 아니라",
  );
}

function toolRefusal({ tool, input }: ToolCall): Refusal {
  if (tool === "Bash" || tool === "PowerShell")
    return { kind: "command", target: typeof input.command === "string" ? input.command : tool };
  return { kind: "other", target: tool };
}

export async function judgeTool(call: ToolCall, scope: PermissionScope): Promise<Verdict> {
  const { tool, input } = call;
  try {
    if (reads.has(tool) || writes.has(tool)) return await judgeFile(call, scope);
    if (tool === "WebFetch") return web(input, scope);
    if (tool === "Task" || tool === "Agent") return { allow: true };
    if (!scope.grants.domains.length && ["Bash", "PowerShell", "TaskStop", "Skill"].includes(tool))
      return { allow: true };
    return deny(toolRefusal(call), "이 작업에 허용되지 않은 도구라");
  } catch {
    const kind = reads.has(tool) ? "read" : writes.has(tool) ? "write" : "other";
    return deny({ kind, target: tool }, "도구의 권한을 확인할 수 없어");
  }
}

// acceptEdits가 별도로 보호하는 설정 파일도 콜백까지 온다.
async function protectedTarget(call: ToolCall, scope: PermissionScope): Promise<Refusal> {
  const { tool, input } = call;
  if (tool === "WebFetch") return { kind: "network", target: new URL(String(input.url)).hostname };
  if (writes.has(tool)) {
    const path = pathOf(call);
    if (typeof path === "string")
      return {
        kind: "write",
        target: await checkedTarget(absolute(path, scope, call.cwd ?? scope.cwd), scope),
      };
  }
  return toolRefusal(call);
}

/** judgeTool을 SDK에 넘길 모양으로 감싼다. */
export function permissionHandlers(
  scope: PermissionScope,
  onRefusal: (refusal: Refusal) => void,
): { hooks: NonNullable<Options["hooks"]>; canUseTool: CanUseTool } {
  const seen = new Set<string>();
  const workingDirs = new Map<string, string>();
  function record(refusal: Refusal) {
    const key = JSON.stringify([refusal.kind, refusal.target]);
    if (!seen.has(key)) {
      seen.add(key);
      onRefusal(refusal);
    }
  }
  const preToolUse: HookCallback = async (event, toolUseID) => {
    if (event.hook_event_name !== "PreToolUse") return {};
    const tool = event.tool_name;
    const id = event.tool_use_id ?? toolUseID;
    const cwd = event.cwd ?? scope.cwd;
    if (id && cwd !== scope.cwd) workingDirs.set(id, cwd);
    const verdict = await judgeTool(
      { tool, cwd, input: event.tool_input as ToolCall["input"] },
      scope,
    );
    if (!verdict.allow) {
      record(verdict.refusal);
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.reason,
        },
      };
    }
    if (tool === "WebFetch")
      return {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      };
    return {};
  };
  return {
    hooks: { PreToolUse: [{ hooks: [preToolUse] }] },
    canUseTool: async (tool, input, context) => {
      const call = { tool, input, cwd: workingDirs.get(context.toolUseID) ?? scope.cwd };
      const verdict = await judgeTool(call, scope);
      if (verdict.allow && reads.has(tool)) return { behavior: "allow" };
      if (!verdict.allow) {
        record(verdict.refusal);
        return { behavior: "deny", message: verdict.reason };
      }
      const refusal = await protectedTarget(call, scope).catch(
        (): Refusal => ({ kind: "other", target: tool }),
      );
      record(refusal);
      const blocked = deny(refusal, "Claude가 별도 승인을 요구해");
      return { behavior: "deny", message: blocked.reason };
    },
  };
}
