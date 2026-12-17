#!/usr/bin/env node
// 일꾼 CLI 업데이트 진입점. 작업 스케줄러가 하루 한 번 이름 없이 돌린다.
//   node dist/update-main.js                 셋 모두: 새 버전이 있으면 받고 시험해, 통과하면 바꾼다
//   node dist/update-main.js codex           하나만
//   node dist/update-main.js agy --retry     전에 떨어진 버전도 다시 시험한다
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveCompanyHome } from "./engine/local/job-store.js";
import { UPDATERS } from "./engine/local/updaters.js";
import { NoticeStore } from "./notices.js";

const companyHome = resolveCompanyHome();
const logDir = join(companyHome, "logs");
mkdirSync(logDir, { recursive: true });

const args = process.argv.slice(2);
const names = args.filter((arg) => !arg.startsWith("--"));
const unknown = names.filter((name) => !UPDATERS.some((updater) => updater.cli === name));
if (unknown.length > 0) {
  console.error(
    `업데이트할 CLI를 알 수 없습니다: ${unknown.join(", ")}. ${UPDATERS.map((u) => u.cli).join(", ")} 중에서 고르거나 이름 없이 실행하세요.`,
  );
  process.exit(1);
}

for (const updater of UPDATERS) {
  if (names.length > 0 && !names.includes(updater.cli)) continue;
  const log = (message: string) => {
    const line = `${new Date().toISOString()} [${updater.cli}] ${message}\n`;
    process.stdout.write(line);
    appendFileSync(join(logDir, "update.log"), line);
  };
  // 하나가 실패해도 나머지 CLI는 업데이트한다.
  try {
    const outcome = await updater.update({
      companyHome,
      notices: new NoticeStore(companyHome),
      retry: args.includes("--retry"),
      log,
      test: (version) => {
        // 떨어진 원인을 볼 수 있게 버전마다 마지막 시험의 원문을 남긴다.
        const events = join(logDir, `selftest-${updater.cli}-${version}.jsonl`);
        writeFileSync(events, "");
        return updater.selftest(companyHome, version, (line) =>
          appendFileSync(events, `${line}\n`),
        );
      },
    });
    log(`결과: ${outcome}`);
  } catch (error) {
    log(`업데이트하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
