#!/usr/bin/env node
// 일꾼 CLI 업데이트 진입점. 작업 스케줄러가 하루 한 번 돌린다.
//   node dist/update-main.js           새 버전이 있으면 받고 시험해, 통과하면 바꾼다
//   node dist/update-main.js --retry   전에 떨어진 버전도 다시 시험한다
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyDriver } from "./engine/local/agy/driver.js";
import { selftest } from "./engine/local/agy/selftest.js";
import { updateAgy } from "./engine/local/agy/update.js";
import { resolveCompanyHome } from "./engine/local/job-store.js";
import { NoticeStore } from "./notices.js";

const companyHome = resolveCompanyHome();
const logDir = join(companyHome, "logs");
mkdirSync(logDir, { recursive: true });

function log(message: string): void {
  const line = `${new Date().toISOString()} [agy] ${message}\n`;
  process.stdout.write(line);
  appendFileSync(join(logDir, "update.log"), line);
}

try {
  const outcome = await updateAgy({
    companyHome,
    notices: new NoticeStore(companyHome),
    retry: process.argv.includes("--retry"),
    log,
    test: (version) => {
      // 떨어진 원인을 볼 수 있게 버전마다 마지막 시험의 원문을 남긴다.
      const events = join(logDir, `selftest-agy-${version}.jsonl`);
      writeFileSync(events, "");
      return selftest({
        companyHome,
        version,
        driver: new AgyDriver(companyHome, { ignoreBlock: true }),
        onRaw: (line) => appendFileSync(events, `${line}\n`),
      });
    },
  });
  log(`결과: ${outcome}`);
} catch (error) {
  log(`업데이트하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
