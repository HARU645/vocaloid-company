// 자동 업데이트하는 일꾼 CLI 목록. 새 CLI는 여기에 한 줄을 더한다.
import { agyUpdater } from "./agy/update.js";
import { claudeUpdater } from "./claude/update.js";
import {
  type CliRelease,
  type CliUpdater,
  type UpdateOptions,
  type UpdateOutcome,
  updateCli,
} from "./cli-update.js";
import { codexUpdater } from "./codex/update.js";

/** 배포 정보의 모양은 CLI마다 달라서 목록에는 감싼 것을 둔다. */
export interface UpdateEntry {
  readonly cli: string;
  selftest: CliUpdater["selftest"];
  update(options: UpdateOptions): Promise<UpdateOutcome>;
}

function entry<R extends CliRelease>(updater: CliUpdater<R>): UpdateEntry {
  return {
    cli: updater.cli,
    selftest: updater.selftest,
    update: (options) => updateCli(updater, options),
  };
}

export const UPDATERS: readonly UpdateEntry[] = [
  entry(agyUpdater),
  entry(codexUpdater),
  entry(claudeUpdater),
];
