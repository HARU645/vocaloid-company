// Claude 드라이버. 전용 claude를 Agent SDK로 턴마다 새로 띄운다.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import { type LaunchCli, launchCli } from "../cli-process.js";
import { type CliSpec, CliVersions } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { parseEvent } from "../driver.js";
import { homeOverlapReason, movedReason, unsafeWriteReason } from "../folders.js";
import { emptyUsage } from "../usage.js";
import { type QueryFn, runSession } from "./session.js";

export const CLAUDE_PROVIDER = "claude";
export const CLAUDE_MODE = "acceptEdits";
export const CLAUDE_CLI: CliSpec = { name: "claude", exe: "claude.exe" };
/** settingsDelivery를 쓸 수 있는 가장 낮은 버전(실측 기록) */
export const MIN_CLAUDE_VERSION = "2.1.327";

const count = z.int().nonnegative();
const usageEvent = z.object({
  type: z.literal("result"),
  model_usage_since_last_result: z.record(
    z.string(),
    z.object({
      inputTokens: count,
      cacheReadInputTokens: count.default(0),
      cacheCreationInputTokens: count.default(0),
      outputTokens: count,
    }),
  ),
});

export class ClaudeDriver implements WorkerDriver {
  usageFromLine(line: string): TokenUsage | null {
    const event = usageEvent.safeParse(parseEvent(line)).data;
    if (!event) return null;
    const models = Object.values(event.model_usage_since_last_result);
    if (!models.length) return null;
    const total = emptyUsage();
    for (const u of models) {
      total.input += u.inputTokens;
      total.cacheRead += u.cacheReadInputTokens;
      total.cacheWrite += u.cacheCreationInputTokens;
      total.output += u.outputTokens;
    }
    return total;
  }

  readonly provider = CLAUDE_PROVIDER;
  readonly liveSteer = true;
  protected readonly versions: CliVersions;

  constructor(
    protected readonly companyHome: string,
    /** 테스트에서 가짜 SDK와 프로세스를 쓰려고 바꿔 끼운다 */
    protected readonly options: { launch?: LaunchCli; query?: QueryFn } = {},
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
    return this.usable((await this.versions.current())?.version);
  }

  private async usable(version: string | undefined): ReturnType<ClaudeDriver["check"]> {
    if (!version || !supported(version))
      return {
        ok: false,
        reason: `Claude CLI ${MIN_CLAUDE_VERSION} 이상이 필요합니다. 저장소에서 npm run install:claude를 실행하세요.`,
      };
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
    const cli = await this.usable((await this.versions.forJob(job.cliVersion))?.version);
    if (!cli.ok) return fail(cli.reason);
    return runSession(input, {
      ...this.options,
      launch: this.launch,
      exe: this.versions.exePath(cli.version),
      home: this.home,
    });
  }
}

function supported(version: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!parts) return false;
  for (const [index, min] of MIN_CLAUDE_VERSION.split(".").entries()) {
    const difference = Number(parts[index + 1]) - Number(min);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
