// Claude 드라이버. 전용 claude를 Agent SDK로 턴마다 새로 띄운다.
import type { Grants, ModeCheck } from "../../types.js";
import { type LaunchCli, launchCli } from "../cli-process.js";
import { type CliSpec, CliVersions } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import type { QueryFn } from "./session.js";

export const CLAUDE_PROVIDER = "claude";
export const CLAUDE_MODE = "acceptEdits";
export const CLAUDE_CLI: CliSpec = { name: "claude", exe: "claude.exe" };
/** settingsDelivery를 쓸 수 있는 가장 낮은 버전(실측 기록) */
export const MIN_CLAUDE_VERSION = "2.1.327";

export class ClaudeDriver implements WorkerDriver {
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

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    throw new Error("구현되지 않음: ClaudeDriver.check");
  }

  checkMode(_mode?: string): ModeCheck {
    throw new Error("구현되지 않음: ClaudeDriver.checkMode");
  }

  async checkWorkspace(_cwd: string): Promise<string | null> {
    throw new Error("구현되지 않음: ClaudeDriver.checkWorkspace");
  }

  async checkGrants(_grants: Grants): Promise<string | null> {
    throw new Error("구현되지 않음: ClaudeDriver.checkGrants");
  }

  async runTurn(_input: TurnInput): Promise<TurnOutcome> {
    throw new Error("구현되지 않음: ClaudeDriver.runTurn");
  }
}
