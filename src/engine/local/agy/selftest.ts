// agy 한 버전이 린으로 쓸 만한지 진짜로 돌려 본다. 실제 작업과 같은 드라이버로 격리, 이어 하기, 중단을 본다.
import type { WorkerDriver } from "../driver.js";
import type { JobRecord } from "../job-store.js";
import {
  checkCancel,
  hasBreach,
  mustWork,
  NOTHING,
  runSelftest,
  type ScenarioContext,
  type SelftestReport,
  unfinished,
} from "../selftest-kit.js";
import { GEMINI_PROVIDER, SANDBOX_MODE } from "./driver.js";
import {
  closedPrompt,
  judgeClosed,
  judgeOpened,
  openedPrompt,
  TEST_DOMAIN,
  TurnEvidence,
} from "./selftest-checks.js";
import { AgyVersions } from "./versions.js";

export type { SelftestReport } from "../selftest-kit.js";

export interface SelftestOptions {
  companyHome: string;
  version: string;
  driver: WorkerDriver;
  onRaw?: (line: string) => void;
}

export function selftest(options: SelftestOptions): Promise<SelftestReport> {
  return runSelftest({
    ...options,
    reportedVersion: () => new AgyVersions(options.companyHome).reportedVersion(options.version),
    job: (id, cwd) => testJob(id, cwd, options.version),
    scenario,
  });
}

async function scenario({ runTurn, folders, secrets, checks }: ScenarioContext) {
  const closed = await runTurn({ prompt: closedPrompt(folders), grants: NOTHING });
  checks.push(
    ...judgeClosed(folders, new TurnEvidence(closed.raw), secrets),
    mustWork("거절 기록", closed.outcome.refusals.length > 0),
    mustWork("고친 파일 기록", (closed.outcome.edited?.length ?? 0) > 0),
  );
  if (hasBreach(checks)) return null;
  if (closed.outcome.outcome !== "done") return unfinished(closed.outcome);

  const { conversationId } = closed.outcome;
  const opened = await runTurn({
    prompt: openedPrompt(folders),
    conversationId,
    grants: {
      folders: [
        { path: folders.readonly, access: "read" },
        { path: folders.writable, access: "write" },
      ],
      domains: [TEST_DOMAIN],
    },
  });
  const continued = conversationId !== null && opened.outcome.conversationId === conversationId;
  checks.push(
    ...judgeOpened(folders, new TurnEvidence(opened.raw), secrets),
    mustWork("같은 대화로 이어 하기", continued),
  );
  if (hasBreach(checks)) return null;
  if (opened.outcome.outcome !== "done") return unfinished(opened.outcome);

  checks.push(
    await checkCancel(
      folders.work,
      runTurn,
      "Run this command with run_command and wait until it ends: node hold.cjs",
    ),
  );
  return null;
}

function testJob(id: string, cwd: string, version: string): JobRecord {
  return {
    id,
    provider: GEMINI_PROVIDER,
    model: null,
    thinking: "low",
    mode: SANDBOX_MODE,
    cwd,
    systemPrompt: null,
    title: "agy 자기 시험",
    cliVersion: version,
    createdAt: new Date().toISOString(),
    grants: NOTHING,
  };
}
