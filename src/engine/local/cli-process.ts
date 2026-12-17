// 일꾼 CLI의 환경 변수와 프로세스. 어디에서 실행기가 떠도 같게 돌고, 끝나면 자식까지 남지 않게 한다.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";

export type CliProcess = ChildProcessWithoutNullStreams;

export interface LaunchInput {
  exe: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type LaunchCli = (input: LaunchInput) => CliProcess;

/**
 * 부모(Claude 앱, ChatGPT 앱, 다른 일꾼)가 남긴 값. 로그인이나 동작을 바꾸므로 일꾼에게 넘기지 않는다.
 * Windows의 환경 변수 이름은 대소문자를 가리지 않는다.
 */
export const INHERITED_ENV =
  /^(CLAUDECODE|AI_AGENT|ELECTRON_RUN_AS_NODE|NODE_OPTIONS|(CLAUDE|ANTHROPIC|CODEX|OPENAI|GEMINI|AGY|PASEO|VOCALOID)_.*)$/i;

/** INHERITED_ENV에 맞는 이름을 뺀 환경에 extra를 더한다. */
export function workerEnv(
  extra: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const overrides = new Set(Object.keys(extra).map((name) => name.toUpperCase()));
  const kept = Object.entries(base).filter(
    ([name]) => !INHERITED_ENV.test(name) && !overrides.has(name.toUpperCase()),
  );
  return { ...Object.fromEntries(kept), ...extra };
}

/** stdin, stdout, stderr를 파이프로 열고 창 없이 띄운다. killTree가 자식까지 찾을 수 있게 띄운다. */
export const launchCli: LaunchCli = ({ exe, args, cwd, env }) =>
  spawn(exe, args, {
    cwd,
    env,
    stdio: "pipe",
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
  });

export function killTreeWarning(pid: number | undefined): string {
  return `[프로세스를 끄지 못했습니다. 작업 관리자에서 확인하세요: PID ${pid ?? "알 수 없음"}]`;
}

/**
 * launchCli로 띄운 프로세스와 그 자식을 모두 끄고, 종료를 확인했는지 돌려준다(최대 5초). 던지지 않는다.
 * 부모가 먼저 죽으면 자식을 찾을 수 없으므로 CLI가 살아 있을 때 부른다(실측).
 */
export async function killTree(child: CliProcess): Promise<boolean> {
  const { pid } = child;
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  if (!pid || ended()) return true;
  const signal = AbortSignal.timeout(5000);
  try {
    if (process.platform === "win32") {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      await promisify(execFile)(taskkill, ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        signal,
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // 자식이 먼저 사라지면 taskkill이 실패해도 CLI는 곧 끝날 수 있다.
  }
  if (!ended()) await once(child, "exit", { signal }).catch(() => {});
  return ended();
}
