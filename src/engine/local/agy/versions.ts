// 린 전용 agy의 위치와 버전 확인.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type CliSpec, CliVersions } from "../cli-versions.js";

export { type CurrentVersion, isVersion } from "../cli-versions.js";

const AGY: CliSpec = { name: "agy", exe: "agy.exe" };

export class AgyVersions extends CliVersions {
  constructor(companyHome: string) {
    super(companyHome, AGY);
  }

  /** 실행 파일이 스스로 밝히는 버전. 실행되지 않으면 던진다. */
  async reportedVersion(version: string): Promise<string> {
    const { stdout } = await promisify(execFile)(this.exePath(version), ["--version"], {
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      timeout: 60_000,
      windowsHide: true,
    });
    return stdout.trim();
  }
}
