// Codex 업데이트. 흐름은 공통(cli-update.ts)이고 여기는 Codex에 맞춘 것만 준다.
import type { CliUpdater } from "../cli-update.js";
import { CliVersions } from "../cli-versions.js";
import { CODEX_CLI, CodexDriver } from "./driver.js";
import { type CodexRelease, fetchCodexRelease, installCodexRelease } from "./release.js";
import { codexSelftest } from "./selftest.js";

export const codexUpdater: CliUpdater<CodexRelease> = {
  cli: "codex",
  worker: "Codex 일꾼",
  accountHint: "Codex 사용량 한도와 로그인",
  rejectedHint: "vocaloid-company의 Codex 드라이버를 새 버전에 맞춰야 한다",
  versions: (companyHome) => new CliVersions(companyHome, CODEX_CLI),
  latest: fetchCodexRelease,
  install: installCodexRelease,
  selftest: (companyHome, version, onRaw) =>
    codexSelftest({
      companyHome,
      version,
      driver: new CodexDriver(companyHome, { ignoreBlock: true }),
      onRaw,
    }),
};
