// 자체 엔진이 쓰는 드라이버 목록. 서버와 실행기가 같은 목록을 쓴다. 새 공급자는 여기에 한 줄을 더한다.
import { AgyDriver } from "./agy/driver.js";
import { ClaudeDriver } from "./claude/driver.js";
import { CodexDriver } from "./codex/driver.js";
import type { WorkerDriver } from "./driver.js";
import { GeminiApiDriver } from "./gemini-api/driver.js";

export function createDrivers(companyHome: string): WorkerDriver[] {
  return [
    new CodexDriver(companyHome),
    new ClaudeDriver(companyHome),
    new AgyDriver(companyHome),
    new GeminiApiDriver(companyHome),
  ];
}
