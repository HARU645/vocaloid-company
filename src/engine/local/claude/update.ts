// Claude 업데이트. 흐름은 공통(cli-update.ts)이고 여기는 Claude에 맞춘 것만 준다.
import type { CliUpdater } from "../cli-update.js";
import { CliVersions } from "../cli-versions.js";
import { CLAUDE_CLI, ClaudeDriver } from "./driver.js";
import { type ClaudeRelease, fetchClaudeRelease, installClaudeRelease } from "./release.js";
import { claudeSelftest } from "./selftest.js";

export const claudeUpdater: CliUpdater<ClaudeRelease> = {
  cli: "claude",
  worker: "Claude 일꾼",
  accountHint: "Claude 사용량 한도와 로그인",
  // 새 claude.exe는 저장소에 배포된 SDK(JS)와 함께 시험된다. 맞지 않으면 SDK를 올리는 쪽이 먼저다.
  rejectedHint: "vocaloid-company의 Agent SDK를 올리거나 Claude 드라이버를 새 버전에 맞춰야 한다",
  versions: (companyHome) => new CliVersions(companyHome, CLAUDE_CLI),
  latest: fetchClaudeRelease,
  install: installClaudeRelease,
  selftest: (companyHome, version, onRaw) =>
    claudeSelftest({
      companyHome,
      version,
      driver: new ClaudeDriver(companyHome, { ignoreBlock: true }),
      onRaw,
    }),
};
