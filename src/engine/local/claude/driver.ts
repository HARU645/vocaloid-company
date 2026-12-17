// Claude 드라이버. 전용 claude를 Agent SDK로 턴마다 새로 띄운다.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import { type LaunchCli, launchCli } from "../cli-process.js";
import { blockedReason, type CliSpec, CliVersions, type CurrentVersion } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { homeOverlapReason, movedReason, unsafeWriteReason } from "../folders.js";
import { type QueryFn, runSession } from "./session.js";
import { readUsage } from "./usage.js";

export const CLAUDE_PROVIDER = "claude";
export const CLAUDE_MODE = "acceptEdits";
export const CLAUDE_CLI: CliSpec = { name: "claude", exe: "claude.exe" };
/** settingsDelivery를 쓸 수 있는 가장 낮은 버전(실측 기록) */
export const MIN_CLAUDE_VERSION = "2.1.327";

export class ClaudeDriver implements WorkerDriver {
  usageReader(): (line: string) => TokenUsage | null {
    return (line) => readUsage(line);
  }

  readonly provider = CLAUDE_PROVIDER;
  readonly liveSteer = true;
  readonly stallAfterMs = 10 * 60_000;
  protected readonly versions: CliVersions;

  constructor(
    protected readonly companyHome: string,
    /** 테스트에서 가짜 SDK와 프로세스를 쓰려고 바꿔 끼운다 */
    /** 자기 시험은 멈춘 버전도 돌려 봐야 풀 수 있다 */
    protected readonly options: { launch?: LaunchCli; query?: QueryFn; ignoreBlock?: boolean } = {},
  ) {
    this.versions = new CliVersions(companyHome, CLAUDE_CLI);
  }

  protected get launch(): LaunchCli {
    return this.options.launch ?? launchCli;
  }

  private get home(): string {
    return join(this.companyHome, "worker-homes", "claude");
  }

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    return this.usable(await this.versions.current());
  }

  private async usable(use: CurrentVersion | null): ReturnType<ClaudeDriver["check"]> {
    const version = use?.version;
    if (!use || !version || !supported(version))
      return {
        ok: false,
        reason: `Claude CLI ${MIN_CLAUDE_VERSION} 이상이 필요합니다. 저장소에서 npm run install:claude를 실행하세요.`,
      };
    const blocked = this.options.ignoreBlock ? null : blockedReason("claude", "Claude 일꾼", use);
    if (blocked !== null) return { ok: false, reason: blocked };
    const login = await stat(join(this.home, ".credentials.json")).catch(() => null);
    if (!login?.isFile())
      return {
        ok: false,
        reason: `Claude 일꾼의 로그인 파일이 없습니다. PowerShell에서 $env:CLAUDE_CONFIG_DIR='${this.home.replaceAll("'", "''")}' 설정 후 claude auth login을 실행하세요.`,
      };
    return { ok: true, version };
  }

  checkMode(mode?: string): ModeCheck {
    if (mode === undefined || mode === CLAUDE_MODE) return { ok: true, mode: CLAUDE_MODE };
    const why =
      mode === "auto" || mode === "bypassPermissions"
        ? "무인 승인으로 권한 검사를 건너뛸 수 있어 허용하지 않습니다"
        : "지원하지 않습니다";
    return {
      ok: false,
      reason: `Claude 모드 "${mode}"는 ${why}. mode를 빼거나 ${CLAUDE_MODE}를 쓰세요.`,
    };
  }

  async checkWorkspace(cwd: string): Promise<string | null> {
    return homeOverlapReason(this.companyHome, cwd);
  }

  async checkGrants(grants: Grants): Promise<string | null> {
    return unsafeWriteReason(this.companyHome, grants);
  }

  async runTurn(input: TurnInput): Promise<TurnOutcome> {
    const { job, grants, signal } = input;
    const fail = (error: string): TurnOutcome => ({
      outcome: signal.aborted ? "cancelled" : "failed",
      conversationId: input.conversationId,
      text: null,
      error: signal.aborted ? null : error,
      refusals: [],
    });
    const unsafe =
      (await movedReason(job.cwd)) ??
      (await this.checkWorkspace(job.cwd)) ??
      (await this.checkGrants(grants));
    if (unsafe !== null) return fail(unsafe);
    const cli = await this.usable(await this.versions.forJob(job.cliVersion));
    if (!cli.ok) return fail(cli.reason);
    return runSession(input, {
      ...this.options,
      launch: this.launch,
      exe: this.versions.exePath(cli.version),
      home: this.home,
    });
  }
}

export function supported(version: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!parts) return false;
  for (const [index, min] of MIN_CLAUDE_VERSION.split(".").entries()) {
    const difference = Number(parts[index + 1]) - Number(min);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
