// Codex 드라이버. 전용 codex의 app-server를 턴마다 새로 띄운다.
import type { Grants, ModeCheck } from "../../types.js";
import { type LaunchCli, launchCli } from "../cli-process.js";
import { type CliSpec, CliVersions } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";

export const CODEX_PROVIDER = "codex";
/** 작업 폴더 안은 자유롭고, 샌드박스 밖 실행은 지휘자에게 묻는다. */
export const CODEX_MODE = "auto";
export const CODEX_CLI: CliSpec = { name: "codex", exe: "bin/codex.exe" };

export class CodexDriver implements WorkerDriver {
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
    throw new Error("구현되지 않음: CodexDriver.check");
  }

  checkMode(_mode?: string): ModeCheck {
    throw new Error("구현되지 않음: CodexDriver.checkMode");
  }

  async checkWorkspace(_cwd: string): Promise<string | null> {
    throw new Error("구현되지 않음: CodexDriver.checkWorkspace");
  }

  async checkGrants(_grants: Grants): Promise<string | null> {
    throw new Error("구현되지 않음: CodexDriver.checkGrants");
  }

  async runTurn(_input: TurnInput): Promise<TurnOutcome> {
    throw new Error("구현되지 않음: CodexDriver.runTurn");
  }
}
