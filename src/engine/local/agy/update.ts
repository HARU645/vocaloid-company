// 린의 agy 업데이트. 흐름은 공통(cli-update.ts)이고 여기는 agy에 맞춘 것만 준다.
import {
  type CliUpdater,
  type UpdateOptions,
  type UpdateOutcome,
  updateCli,
} from "../cli-update.js";
import { AgyDriver } from "./driver.js";
import { type AgyRelease, downloadRelease, fetchRelease } from "./release.js";
import { selftest } from "./selftest.js";
import { AgyVersions } from "./versions.js";

export type { UpdateOptions, UpdateOutcome } from "../cli-update.js";

export const agyUpdater: CliUpdater<AgyRelease> = {
  cli: "agy",
  worker: "린",
  accountHint: "Gemini 사용량 한도와 로그인",
  rejectedHint: "vocaloid-company의 린 드라이버를 새 버전에 맞춰야 한다",
  versions: (companyHome) => new AgyVersions(companyHome),
  latest: (fetcher) => fetchRelease(fetcher),
  install: downloadRelease,
  selftest: (companyHome, version, onRaw) =>
    selftest({
      companyHome,
      version,
      driver: new AgyDriver(companyHome, { ignoreBlock: true }),
      onRaw,
    }),
};

export function updateAgy(options: UpdateOptions): Promise<UpdateOutcome> {
  return updateCli(agyUpdater, options);
}
