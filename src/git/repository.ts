// 저장소 열기. git을 돌려도 안전한 저장소인지 먼저 확인한다.
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { assertDirectory } from "../engine/cwd.js";
import { ToolError } from "../mcp/tool-result.js";
import { type GitResult, type GitRunOptions, type RunGit, redactUrl } from "./run-git.js";

export interface Repository {
  /** 저장소 최상위 폴더의 실제 경로 */
  root: string;
  /** 최상위에서 본 작업 폴더. 최상위면 ".", 아니면 "a/b/" */
  scope: string;
  /** 커밋이 하나도 없으면 null */
  head: string | null;
  /** 브랜치 위에 있지 않으면 null */
  branch: string | null;
  git(args: readonly string[], options?: GitRunOptions): Promise<GitResult>;
  /** 실패하면 git_failed 오류를 던지고, 성공하면 출력을 돌려준다 */
  must(args: readonly string[], options?: GitRunOptions): Promise<string>;
}

/**
 * 저장소 설정 중 프로그램을 실행하지 않는 것. 여기 없는 설정이 있으면 거절한다.
 * 일꾼은 하위 폴더에 저장소를 새로 만들 수 있고, git은 그 저장소의 설정대로 프로그램을 실행한다(filter, sshCommand, hook.* 등).
 * 실행되는 설정을 골라 막으면 git이 새 설정을 더할 때마다 구멍이 생기므로 반대로 적는다.
 */
const HARMLESS = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|longpaths|quotepath|untrackedcache|commitgraph|compression|whitespace|abbrev|preloadindex|fscache|excludesfile|attributesfile|checkstat|trustctime|sparsecheckout|sparsecheckoutcone|hidedotfiles|protectntfs|bigfilethreshold)$/,
  // 실행할 때 우리 값으로 덮어쓴다(run-git.ts).
  /^core\.(hookspath|fsmonitor)$/,
  /^remote\..+\.(url|pushurl|fetch|push|tagopt|prune|prunetags|mirror|gh-resolved|promisor|partialclonefilter|skipfetchall|skipdefaultupdate)$/,
  /^remote\.pushdefault$/,
  /^lfs\.repositoryformatversion$/,
  /^lfs\..+\.(access|locksverify)$/,
  /^commit\.gpgsign$/,
  /^(user|branch|extensions|submodule|init|pull|push|fetch|rebase|color|status|log|advice|i18n|gc|pack|index|feature|maintenance|gitflow|gui|github|vscode|github-pr)\./,
];

/** 위 목록에 걸리지만 프로그램을 실행하는 것 */
const EXCLUDED = /^gc\.recentobjectshook$/;

export async function openRepository(run: RunGit, cwd: string): Promise<Repository> {
  await assertDirectory(cwd);
  const folder = await realpath(cwd);
  const top = await run(folder, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (top.code !== 0) {
    throw new ToolError(
      "not_a_repository",
      `"${folder}"에서 git 저장소를 열지 못했습니다(${firstLine(top.stderr)}). git 저장소인 폴더를 주거나, 새 저장소라면 하루에게 만들지 물어보세요.`,
    );
  }
  const [topLine = "", prefix = ""] = top.stdout.split("\n");
  const root = resolve(topLine);
  const git: Repository["git"] = (args, options) => run(root, args, options);
  await assertSafeConfig(git, root);
  const must: Repository["must"] = async (args, options) => {
    const result = await git(args, options);
    if (result.code !== 0 || result.truncated) throw gitFailed(args[0] ?? "", result);
    return result.stdout;
  };
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const branch = await git(["symbolic-ref", "--short", "--quiet", "HEAD"]);
  return {
    root,
    scope: prefix === "" ? "." : prefix,
    head: head.code === 0 ? head.stdout.trim() : null,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    git,
    must,
  };
}

async function assertSafeConfig(git: Repository["git"], root: string): Promise<void> {
  const result = await git(["config", "--list", "--show-scope", "-z"]);
  if (result.code !== 0) throw gitFailed("config", result);
  const unsafe = new Set<string>();
  const fields = result.stdout.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    // 하루의 전역 설정은 믿는다. 일꾼은 그 파일을 고칠 수 없다.
    if (fields[i] !== "local" && fields[i] !== "worktree") continue;
    const key = (fields[i + 1] ?? "").split("\n")[0]?.toLowerCase() ?? "";
    if (EXCLUDED.test(key) || !HARMLESS.some((pattern) => pattern.test(key))) unsafe.add(key);
  }
  if (unsafe.size === 0) return;
  throw new ToolError(
    "unsafe_repository",
    `저장소 "${root}"의 설정에 프로그램을 실행할 수 있거나 확인되지 않은 항목이 있어 git을 쓰지 않았습니다: ${[...unsafe].slice(0, 5).join(", ")}. 하루에게 직접 넣은 설정인지 묻고, 이 저장소의 커밋은 PC에서 해 달라고 하세요.`,
  );
}

export function gitFailed(command: string, result: GitResult): ToolError {
  const reason = result.timedOut
    ? "제한 시간 안에 끝나지 않음"
    : result.truncated
      ? "출력이 너무 큼"
      : redactUrl(result.stderr.trim()).slice(0, 800) || `종료 코드 ${result.code}`;
  return new ToolError(
    "git_failed",
    `git ${command}가 실패했습니다: ${reason}. 원인을 확인하고, PC에서 풀어야 하는 일이면 하루에게 알리세요.`,
  );
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] || "이유 없음";
}
