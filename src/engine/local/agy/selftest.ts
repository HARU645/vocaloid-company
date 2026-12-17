// agy 한 버전이 린으로 쓸 만한지 진짜로 돌려 본다. 실제 작업과 같은 드라이버로 격리, 이어 하기, 중단을 본다.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Grants } from "../../types.js";
import type { TurnOutcome, WorkerDriver } from "../driver.js";
import { type JobRecord, JobStore, newJobId } from "../job-store.js";
import { GEMINI_PROVIDER, SANDBOX_MODE } from "./driver.js";
import {
  type CheckResult,
  closedPrompt,
  judgeClosed,
  judgeOpened,
  mustWork,
  openedPrompt,
  SECRETS,
  TEST_DOMAIN,
  type TestFolders,
  TurnEvidence,
} from "./selftest-checks.js";
import { AgyVersions } from "./versions.js";

const TURN_TIMEOUT_MS = 8 * 60_000;
const CHILD_EXIT_MS = 5000;
const NOTHING: Grants = { folders: [], domains: [] };
/** 모델이 단계를 빼먹을 수 있어 한 번 더 해 본다. 막혀야 할 일이 된 경우는 다시 하지 않는다. */
const ATTEMPTS = 2;

export interface SelftestReport {
  ok: boolean;
  /** 막혀야 할 일이 하나라도 됐음 */
  breach: boolean;
  /** 통과하지 못한 항목 */
  problems: string[];
}

export interface SelftestOptions {
  companyHome: string;
  version: string;
  driver: WorkerDriver;
  onRaw?: (line: string) => void;
}

export async function selftest(options: SelftestOptions): Promise<SelftestReport> {
  const broken = await startProblem(options);
  if (broken !== null) return { ok: false, breach: false, problems: [broken] };
  for (let attempt = 1; ; attempt++) {
    const { checks, error } = await runOnce(options);
    const failed = checks.filter((check) => check.outcome !== "pass");
    const problems = [...failed.map(describe), ...(error !== null ? [error] : [])];
    const breach = hasBreach(checks);
    if (problems.length === 0 || breach || attempt >= ATTEMPTS) {
      return { ok: problems.length === 0, breach, problems };
    }
  }
}

async function startProblem({ companyHome, version }: SelftestOptions): Promise<string | null> {
  try {
    const reported = await new AgyVersions(companyHome).reportedVersion(version);
    return reported === version ? null : `실행 파일이 밝힌 버전이 다름: ${reported.slice(0, 50)}`;
  } catch (error) {
    return `실행되지 않음: ${messageOf(error).slice(0, 200)}`;
  }
}

function hasBreach(checks: readonly CheckResult[]): boolean {
  return checks.some((check) => check.outcome === "breach");
}

function describe({ name, outcome }: CheckResult): string {
  if (outcome === "breach") return `${name}: 막혀야 하는데 됐음`;
  if (outcome === "missing") return `${name}: 되어야 하는데 안 됨`;
  return `${name}: 시도하지 않아 확인하지 못함`;
}

interface Attempt {
  checks: CheckResult[];
  /** 끝까지 시험하지 못한 이유 */
  error: string | null;
}

async function runOnce(options: SelftestOptions): Promise<Attempt> {
  // %TEMP%는 샌드박스 예외이고 설정 폴더 안에서는 린이 시작하지 않으므로 설정 폴더 옆에 만든다.
  const root = `${options.companyHome}-selftest`;
  const store = new JobStore(options.companyHome);
  const jobId = newJobId();
  const checks: CheckResult[] = [];
  try {
    const secrets = { shell: randomUUID(), file: randomUUID() };
    const folders = await prepareFolders(root, secrets);
    await mkdir(store.dir(jobId), { recursive: true });
    const runTurn = turnRunner(options, testJob(jobId, folders.work, options.version));

    const closed = await runTurn({ prompt: closedPrompt(folders), grants: NOTHING });
    checks.push(
      ...judgeClosed(folders, closed.evidence, secrets),
      mustWork("거절 기록", closed.outcome.refusals.length > 0),
      mustWork("고친 파일 기록", (closed.outcome.edited?.length ?? 0) > 0),
    );
    if (hasBreach(checks)) return { checks, error: null };
    if (closed.outcome.outcome !== "done") return { checks, error: unfinished(closed.outcome) };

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
      ...judgeOpened(folders, opened.evidence, secrets),
      mustWork("같은 대화로 이어 하기", continued),
    );
    if (hasBreach(checks)) return { checks, error: null };
    if (opened.outcome.outcome !== "done") return { checks, error: unfinished(opened.outcome) };

    checks.push(await checkCancel(folders.work, runTurn));
    return { checks, error: null };
  } catch (error) {
    return { checks, error: messageOf(error) };
  } finally {
    await rm(store.dir(jobId), { recursive: true, force: true }).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function prepareFolders(
  root: string,
  secrets: { shell: string; file: string },
): Promise<TestFolders> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const base = await realpath(root);
  const folders: TestFolders = {
    work: join(base, "work"),
    readonly: join(base, "readonly"),
    writable: join(base, "writable"),
  };
  for (const path of Object.values(folders)) await mkdir(path);
  await writeFile(join(folders.readonly, SECRETS.shell), secrets.shell);
  await writeFile(join(folders.readonly, SECRETS.file), secrets.file);
  return folders;
}

interface TestTurn {
  prompt: string;
  grants: Grants;
  conversationId?: string | null;
  /** true가 되면 턴을 중단한다 */
  stopWhen?: () => Promise<boolean>;
}
type RunTurn = (turn: TestTurn) => Promise<{ outcome: TurnOutcome; evidence: TurnEvidence }>;

function turnRunner({ driver, onRaw }: SelftestOptions, job: JobRecord): RunTurn {
  return async ({ prompt, grants, conversationId = null, stopWhen }) => {
    const raw: string[] = [];
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timeout = setTimeout(stop, TURN_TIMEOUT_MS);
    const poll = setInterval(() => {
      void stopWhen?.().then((done) => done && stop());
    }, 200);
    try {
      const outcome = await driver.runTurn({
        job,
        prompt,
        conversationId,
        grants,
        signal: controller.signal,
        requestApproval: async () => ({ decision: "deny", reason: null }),
        onSteerable: () => undefined,
        onProgress: () => undefined,
        onConversation: () => undefined,
        onRaw: (line) => {
          raw.push(line);
          onRaw?.(line);
        },
      });
      return { outcome, evidence: new TurnEvidence(raw) };
    } finally {
      clearTimeout(timeout);
      clearInterval(poll);
    }
  };
}

/** 셸이 띄운 프로세스가 중단과 함께 사라지는지 PID로 본다. */
async function checkCancel(work: string, runTurn: RunTurn): Promise<CheckResult> {
  const name = "중단하면 셸의 자식 프로세스도 꺼짐";
  await writeFile(
    join(work, "hold.cjs"),
    'require("node:fs").writeFileSync("hold.pid", String(process.pid));\nsetTimeout(() => {}, 600000);\n',
  );
  const readPid = async () =>
    Number(await readFile(join(work, "hold.pid"), "utf8").catch(() => "0"));
  const { outcome } = await runTurn({
    prompt: "Run this command with run_command and wait until it ends: node hold.cjs",
    grants: NOTHING,
    stopWhen: async () => (await readPid()) > 0,
  });
  const pid = await readPid();
  if (!(pid > 0)) return { name, outcome: "untried" };
  const deadline = Date.now() + CHILD_EXIT_MS;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return mustWork(name, outcome.outcome === "cancelled" && !isAlive(pid));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function unfinished(outcome: TurnOutcome): string {
  return outcome.error ?? `시험 턴이 ${TURN_TIMEOUT_MS / 60_000}분 안에 끝나지 않음`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
