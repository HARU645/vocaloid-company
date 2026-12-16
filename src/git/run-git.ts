// git 실행. 저장소가 정한 프로그램을 돌리지 않게 하는 설정을 여기 한곳에서 붙인다.
// 일꾼이 고친 저장소에서 샌드박스 밖의 git을 돌리므로, git은 반드시 이 함수로만 부른다.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** maxBytes를 넘어 출력을 잘랐다 */
  truncated: boolean;
  timedOut: boolean;
}

export interface GitRunOptions {
  stdin?: string;
  maxBytes?: number;
  timeoutMs?: number;
}

export type RunGit = (
  cwd: string,
  args: readonly string[],
  options?: GitRunOptions,
) => Promise<GitResult>;

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** 물려받으면 다른 저장소를 보게 되는 변수 */
const REDIRECTING = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
];

export interface GitRunnerOptions {
  /** 빈 훅 폴더를 둘 곳. 일꾼이 쓸 수 없는 폴더여야 한다 */
  companyHome: string;
  /** push에 허용할 방식. 로컬 경로(file)로 push하면 받는 저장소의 훅이 실행된다 */
  protocols?: readonly string[];
}

export function createGitRunner(options: GitRunnerOptions): RunGit {
  const hooksDir = join(options.companyHome, "empty-hooks");
  const protocols = (options.protocols ?? ["https", "ssh"]).join(":");
  return async (cwd, args, { stdin, maxBytes, timeoutMs } = {}) => {
    await mkdir(hooksDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_ALLOW_PROTOCOL: protocols,
      GIT_OPTIONAL_LOCKS: "0",
      // 화면이 없으므로 로그인 창이나 질문에서 멈추지 않고 실패하게 한다.
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      LC_ALL: "C",
      NoDefaultCurrentDirectoryInExePath: "1",
    };
    for (const name of REDIRECTING) delete env[name];
    const full = [
      "-C",
      cwd,
      "--literal-pathspecs",
      ...["-c", `core.hooksPath=${hooksDir.replaceAll("\\", "/")}`],
      ...["-c", "core.fsmonitor=false"],
      ...["-c", "core.quotePath=false"],
      ...["-c", "safe.bareRepository=explicit"],
      ...["-c", "diff.ignoreSubmodules=dirty"],
      // 커밋 뒤의 자동 정리는 뒤에 남아 돌며 응답을 붙잡을 수 있다. 정리는 하루가 git을 쓸 때 돈다.
      ...["-c", "gc.auto=0", "-c", "maintenance.auto=false"],
      ...args,
    ];
    const limit = maxBytes ?? DEFAULT_MAX_BYTES;
    return new Promise<GitResult>((resolve, reject) => {
      // Windows는 실행할 폴더에서 git.exe를 먼저 찾는다. 작업 폴더에서 띄우면 심어 둔 git.exe가 돈다.
      const child = spawn("git", full, { cwd: hooksDir, env, windowsHide: true });
      const out: Buffer[] = [];
      let size = 0;
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      const stop = () => {
        child.kill();
        // git이 띄운 프로세스가 남아 있어도 기다리지 않는다.
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs ?? DEFAULT_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (truncated) return;
        out.push(chunk);
        size += chunk.length;
        if (size > limit) {
          truncated = true;
          stop();
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (stderr.length < 8000) stderr += chunk;
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin ?? "");
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr, truncated, timedOut });
      });
    });
  };
}

/** 주소에 든 토큰을 지운다. git의 오류 문장에도 주소가 나온다. */
export function redactUrl(text: string): string {
  return text.replace(/(:\/\/)[^@/\s]+@/g, "$1");
}
