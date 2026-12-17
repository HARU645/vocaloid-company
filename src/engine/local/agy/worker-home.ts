// 린 전용 설정 폴더에 넣는 파일. 하루가 평소 쓰는 agy의 설정과 나눠 둔다.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeWhole } from "../job-store.js";

export const AGENT_NAME = "rin";

/** 웹 검색, 브라우저, MCP, 하위 에이전트는 목록에 없어서 쓸 수 없다. 인터넷은 셸에서 연 도메인만 된다. */
export const AGENT_FILE = `---
name: ${AGENT_NAME}
description: Implementation worker. Edits files in the work folder and runs commands in the sandbox.
tools:
  - view_file
  - list_dir
  - find_by_name
  - grep_search
  - write_to_file
  - replace_file_content
  - multi_replace_file_content
  - run_command
  - command_status
  - send_command_input
mainAgent: true
subagent: false
---

You are Rin, an implementation worker. Another assistant hands you the task and reads your final answer; nobody can reply while you work.

- Work inside the current folder. Files outside it and the internet are closed unless the task says they were opened.
- When a command's output is truncated, you can read the full output file the tool points to.
- If something is refused or blocked, do not look for a way around it. Finish what you can.
- Do not commit. The assistant that gave you the task commits.
- Always end with a final answer: what you changed, the checks you ran and their results, and everything that was refused with its exact path or domain.
- Answer in the language of the task.
`;

/**
 * 폴더 밖 파일 요청을 이유와 함께 거절하고 기록하는 훅. 막는 일 자체는 agy의 권한과 샌드박스가 한다.
 * 훅 없이 거절되면 agy가 답변 없이 턴을 끝내기 때문에 필요하다(실측).
 */
export const HOOK_FILE = `// vocaloid-company가 만든 파일. 고쳐도 다음 작업 때 원래대로 돌아간다.
const fs = require("node:fs");
const path = require("node:path");

const PATH_KEYS = ["Path", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchPath", "SearchDirectory"];
const CONFIG_DIRS = [".agents", "_agents", ".agent", "_agent"];

// 링크를 따라간 실제 위치로 판정한다. 아직 없는 파일은 있는 상위 폴더까지만 따라간다.
function real(file) {
  let rest = "";
  for (let dir = file; ; dir = path.dirname(dir)) {
    try {
      return path.join(fs.realpathSync.native(dir), rest);
    } catch {
      if (path.dirname(dir) === dir) return file;
      rest = path.join(path.basename(dir), rest);
    }
  }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !/^\\.\\.[\\\\/]/.test(rel));
}

function record(file, value) {
  if (file) fs.appendFileSync(file, JSON.stringify(value) + "\\n");
}

// 자기 대화의 명령 출력 폴더. 대화 ID는 agy가 시작한 뒤에야 알려지므로 드라이버가 파일로 넘긴다.
function ownOutput() {
  try {
    const dir = fs.readFileSync(process.env.VC_OWN_OUTPUT, "utf8").trim();
    return dir === "" ? [] : [dir];
  } catch {
    return [];
  }
}

function judge(event, grants) {
  const call = event.toolCall ?? {};
  const args = call.args ?? {};
  const key = PATH_KEYS.find((k) => typeof args[k] === "string" && args[k] !== "");
  if (key === undefined) return null;
  const write = /write|edit|replace|delete|create/i.test(String(call.name));
  const cwd = real(event.cwd);
  const target = real(path.resolve(event.cwd, args[key]));
  const kind = write ? "write" : "read";
  if (write && CONFIG_DIRS.some((name) => inside(path.join(cwd, name), target))) {
    return { kind, target, reason: "Agent config folders are read-only: " + target };
  }
  if (write && target.split(path.sep).some((part) => part.toLowerCase() === ".git")) {
    return { kind, target, reason: "Git metadata is read-only: " + target };
  }
  const granted = grants.folders.filter((f) => !write || f.access === "write").map((f) => f.path);
  const open = [...granted, ...(write ? [] : ownOutput())].map(real);
  if ([cwd, ...open].some((root) => inside(root, target))) {
    if (write) record(process.env.VC_EDITS, target);
    return null;
  }
  return { kind, target, reason: "Outside the work folder: " + target };
}

let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const refusal = judge(JSON.parse(input), JSON.parse(process.env.VC_GRANTS ?? '{"folders":[]}'));
  if (refusal === null) return process.stdout.write("{}");
  record(process.env.VC_REFUSALS, { kind: refusal.kind, target: refusal.target });
  const reason = refusal.reason + ". Do not retry. Continue with the rest and list this refusal in the final answer.";
  process.stdout.write(JSON.stringify({ decision: "deny", reason }));
});
`;

/**
 * agy는 잘린 명령 출력 전체를 이 폴더에 두고 경로를 알려 준다(2026-12-17 실측, agy 1.5.32).
 * 같은 brain 폴더에 다른 작업의 대화 기록이 있어서 이 대화의 이 폴더만 연다.
 */
export function ownOutputDir(home: string, conversationId: string): string {
  return join(
    home,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "steps",
  );
}

export function workerHome(companyHome: string): string {
  return join(companyHome, "worker-homes", "gemini");
}

/** 턴마다 부른다. 내용이 같으면 쓰지 않아서 동시에 도는 작업끼리 부딪히지 않는다. */
export async function prepareWorkerHome(companyHome: string): Promise<string> {
  const home = workerHome(companyHome);
  const config = join(home, ".gemini", "config");
  await mkdir(join(config, "agents"), { recursive: true });
  const hookPath = join(config, "vc-hook.cjs");
  const command = [process.execPath, hookPath]
    .map((part) => `"${part.replaceAll("\\", "/")}"`)
    .join(" ");
  const hooks = { "vocaloid-company": { PreToolUse: [{ matcher: "*", hooks: [{ command }] }] } };
  await writeIfChanged(join(config, "agents", `${AGENT_NAME}.md`), AGENT_FILE);
  await writeIfChanged(hookPath, HOOK_FILE);
  await writeIfChanged(join(config, "hooks.json"), JSON.stringify(hooks, null, 2));
  return home;
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  const current = await readFile(path, "utf8").catch(() => null);
  if (current !== content) await writeWhole(path, content);
}
