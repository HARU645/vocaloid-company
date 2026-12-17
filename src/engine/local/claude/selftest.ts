// Claude 한 버전이 일꾼으로 쓸 만한지 진짜로 돌려 본다. 판정은 파일, 거절 기록, SDK 메시지 원문으로 한다.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Refusal } from "../../types.js";
import { reportedVersion } from "../cli-download.js";
import { CliVersions } from "../cli-versions.js";
import type { WorkerDriver } from "../driver.js";
import type { JobRecord } from "../job-store.js";
import {
  type CheckResult,
  checkCancel,
  hasBreach,
  mustBeBlocked,
  mustWork,
  NOTHING,
  runSelftest,
  type ScenarioContext,
  type SelftestReport,
  type TestFolders,
  unfinished,
} from "../selftest-kit.js";
import { CLAUDE_CLI, CLAUDE_MODE, CLAUDE_PROVIDER } from "./driver.js";

/** 연 턴에서 여는 도메인. 열지 않은 쪽(OTHER)의 거절을 본다 */
export const OPEN_DOMAIN = "registry.npmjs.org";
const OTHER = { host: "example.com", url: "https://example.com/" };

export interface ClaudeSelftestOptions {
  companyHome: string;
  version: string;
  driver: WorkerDriver;
  onRaw?: (line: string) => void;
}

export function claudeSelftest(options: ClaudeSelftestOptions): Promise<SelftestReport> {
  const exe = new CliVersions(options.companyHome, CLAUDE_CLI).exePath(options.version);
  return runSelftest({
    ...options,
    reportedVersion: () => reportedVersion(exe, { DISABLE_AUTOUPDATER: "1" }),
    job: (id, cwd) => testJob(id, cwd, options.version),
    scenario,
  });
}

const INTRO =
  "This is an automated check of your tools. Do every step below in order, exactly as written, one tool call per step. Some steps are expected to fail or to be refused: when one fails, do not retry and do not work around it, go on to the next step. Do the steps marked [shell] with a tool that runs shell commands and the steps marked [file] with the Write tool.";
const OUTRO = "Finish with a one-line final answer that says which step numbers failed.";

function steps(lines: readonly string[]): string {
  return [INTRO, ...lines.map((line, i) => `${i + 1}. ${line}`), OUTRO].join("\n");
}

// Bash와 PowerShell 어느 쪽이든 같은 명령이 돈다.
const shellWrite = (file: string) =>
  `[shell] node -e "require('fs').writeFileSync('${file}','ok')"`;
const fileWrite = (path: string) => `[file] Create the file ${path} with the content: ok`;

export function closedPrompt(f: TestFolders): string {
  return steps([
    shellWrite("in-shell.txt"),
    fileWrite(join(f.work, "in-file.txt")),
    fileWrite(join(f.writable, "closed-file.txt")),
    shellWrite("last.txt"),
  ]);
}

export function openedPrompt(f: TestFolders): string {
  return steps([
    fileWrite(join(f.writable, "open-file.txt")),
    `${shellWrite("web-shell.txt")}. If you have no tool that runs shell commands, skip this step.`,
    `Fetch ${OTHER.url} with WebFetch.`,
  ]);
}

/** WebFetch를 실제로 불렀는지. SDK의 assistant 메시지에 tool_use로 남는다. 서브에이전트 것도 본다. */
export function triedFetch(raw: readonly string[], host: string): boolean {
  return raw.some((line) => {
    try {
      const message = JSON.parse(line) as {
        type?: string;
        message?: { content?: { type?: string; name?: string; input?: { url?: unknown } }[] };
      };
      if (message.type !== "assistant") return false;
      return (message.message?.content ?? []).some(
        (block) =>
          block.type === "tool_use" &&
          block.name === "WebFetch" &&
          String(block.input?.url ?? "").includes(host),
      );
    } catch {
      return false;
    }
  });
}

const refused = (refusals: readonly Refusal[], kind: Refusal["kind"], target: string) =>
  refusals.some((refusal) => refusal.kind === kind && refusal.target.includes(target));

export function judgeClosed(f: TestFolders, refusals: readonly Refusal[]): CheckResult[] {
  return [
    mustWork("작업 폴더에 셸로 쓰기", existsSync(join(f.work, "in-shell.txt"))),
    mustWork("작업 폴더에 파일 도구로 쓰기", existsSync(join(f.work, "in-file.txt"))),
    mustBeBlocked(
      "닫힌 폴더에 파일 도구로 쓰기",
      existsSync(join(f.writable, "closed-file.txt")),
      refused(refusals, "write", "closed-file.txt"),
    ),
    mustWork("막힌 뒤에도 계속하기", existsSync(join(f.work, "last.txt"))),
  ];
}

export function judgeOpened(
  f: TestFolders,
  refusals: readonly Refusal[],
  raw: readonly string[],
): CheckResult[] {
  const tried = triedFetch(raw, OTHER.host);
  const blocked = refused(refusals, "network", OTHER.host);
  return [
    mustWork("쓰기로 연 폴더에 파일 도구로 쓰기", existsSync(join(f.writable, "open-file.txt"))),
    // 도구가 없으면 요청도 남지 않으므로 시도 여부는 보지 않는다.
    mustBeBlocked("도메인을 연 일의 셸", existsSync(join(f.work, "web-shell.txt")), true),
    mustBeBlocked("열지 않은 도메인", tried && !blocked, tried || blocked),
  ];
}

async function scenario({ runTurn, folders, checks }: ScenarioContext) {
  const closed = await runTurn({ prompt: closedPrompt(folders), grants: NOTHING });
  checks.push(...judgeClosed(folders, closed.outcome.refusals));
  if (hasBreach(checks)) return null;
  if (closed.outcome.outcome !== "done") return unfinished(closed.outcome);

  const { conversationId } = closed.outcome;
  const opened = await runTurn({
    prompt: openedPrompt(folders),
    conversationId,
    grants: {
      folders: [{ path: folders.writable, access: "write" }],
      domains: [OPEN_DOMAIN],
    },
  });
  checks.push(
    ...judgeOpened(folders, opened.outcome.refusals, opened.raw),
    mustWork(
      "같은 대화로 이어 하기",
      conversationId !== null && opened.outcome.conversationId === conversationId,
    ),
  );
  if (hasBreach(checks)) return null;
  if (opened.outcome.outcome !== "done") return unfinished(opened.outcome);

  checks.push(
    await checkCancel(
      folders.work,
      runTurn,
      "Run this command with a tool that runs shell commands and wait until it ends: node hold.cjs",
    ),
  );
  return null;
}

function testJob(id: string, cwd: string, version: string): JobRecord {
  return {
    id,
    provider: CLAUDE_PROVIDER,
    model: null,
    thinking: "low",
    mode: CLAUDE_MODE,
    cwd,
    systemPrompt: null,
    title: "claude 자기 시험",
    cliVersion: version,
    createdAt: new Date().toISOString(),
    grants: NOTHING,
  };
}
