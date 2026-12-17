// Codex 드라이버. 전용 codex의 app-server를 턴마다 새로 띄운다.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import { type LaunchCli, launchCli } from "../cli-process.js";
import { type CliSpec, CliVersions } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { parseEvent } from "../driver.js";
import { homeOverlapReason, movedReason, unsafeWriteReason } from "../folders.js";
import { runSession } from "./session.js";

export const CODEX_PROVIDER = "codex";
/** 작업 폴더 안은 자유롭고, 샌드박스 밖 실행은 지휘자에게 묻는다. */
export const CODEX_MODE = "auto";
export const CODEX_CLI: CliSpec = { name: "codex", exe: "bin/codex.exe" };

const count = z.int().nonnegative();
const usageEvent = z.object({
  method: z.literal("thread/tokenUsage/updated"),
  params: z.object({
    tokenUsage: z.object({
      last: z.object({
        inputTokens: count,
        cachedInputTokens: count.default(0),
        cacheWriteInputTokens: count.default(0),
        outputTokens: count,
      }),
    }),
  }),
});

export class CodexDriver implements WorkerDriver {
  usageFromLine(line: string): TokenUsage | null {
    const event = usageEvent.safeParse(parseEvent(line)).data;
    if (!event) return null;
    const u = event.params.tokenUsage.last;
    if (u.cachedInputTokens > u.inputTokens) return null;
    return {
      input: u.inputTokens - u.cachedInputTokens,
      cacheRead: u.cachedInputTokens,
      cacheWrite: u.cacheWriteInputTokens,
      output: u.outputTokens,
    };
  }

  readonly provider = CODEX_PROVIDER;
  readonly liveSteer = true;
  protected readonly versions: CliVersions;
  protected readonly launch: LaunchCli;

  constructor(
    protected readonly companyHome: string,
    /** 테스트에서 가짜 app-server를 띄우려고 바꿔 끼운다 */
    options: { launch?: LaunchCli } = {},
  ) {
    this.versions = new CliVersions(companyHome, CODEX_CLI);
    this.launch = options.launch ?? launchCli;
  }

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    return this.usable(null);
  }

  private get home(): string {
    return join(this.companyHome, "worker-homes", "codex");
  }

  private async usable(
    version: string | null,
  ): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    const use = await this.versions.forJob(version);
    if (!use)
      return {
        ok: false,
        reason: `전용 Codex가 ${this.versions.dir}에 없습니다. PC의 저장소에서 npm run install:codex를 실행하세요.`,
      };
    const auth = join(this.home, "auth.json");
    if (!(await stat(auth).catch(() => null))?.isFile()) {
      return {
        ok: false,
        reason: `Codex 로그인 파일(${auth})이 없습니다. PowerShell에서 $env:CODEX_HOME='${this.home.replaceAll("'", "''")}'; codex login 을 실행하세요.`,
      };
    }
    return { ok: true, version: use.version };
  }

  checkMode(mode?: string): ModeCheck {
    if (mode === undefined || mode === CODEX_MODE) return { ok: true, mode: CODEX_MODE };
    const reason =
      mode === "auto-review"
        ? "샌드박스 밖 실행을 자동으로 승인할 수 있어"
        : mode === "full-access"
          ? "샌드박스 없이 실행되어"
          : "지원하지 않는 값이라";
    return {
      ok: false,
      reason: `codex 모드 "${mode}"는 ${reason} 사용할 수 없습니다. mode를 빼거나 "auto"로 맡기세요.`,
    };
  }

  checkWorkspace(cwd: string): Promise<string | null> {
    return homeOverlapReason(this.companyHome, cwd);
  }

  async checkGrants(grants: Grants): Promise<string | null> {
    if (grants.domains.length)
      return "codex에는 도메인을 열 수 없습니다. claude나 gemini에 맡기세요.";
    return unsafeWriteReason(this.companyHome, grants);
  }

  async runTurn(input: TurnInput): Promise<TurnOutcome> {
    const { job, grants, conversationId } = input;
    const fail = (error: string): TurnOutcome => ({
      outcome: input.signal.aborted ? "cancelled" : "failed",
      conversationId,
      text: null,
      error: input.signal.aborted ? null : error,
      refusals: [],
    });
    const reason =
      (await movedReason(job.cwd)) ??
      (await this.checkWorkspace(job.cwd)) ??
      (await this.checkGrants(grants));
    if (reason) return fail(reason);
    const checked = await this.usable(job.cliVersion);
    if (!checked.ok) return fail(checked.reason);
    return runSession(input, {
      exe: this.versions.exePath(checked.version),
      home: this.home,
      launch: this.launch,
    });
  }
}
