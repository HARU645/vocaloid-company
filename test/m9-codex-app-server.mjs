// 가짜 codex app-server. 메시지 모양은 docs/m9-measured/codex.md를 따른다.
// 시나리오 파일이 시키는 대로 답하고, 받은 메시지를 모두 기록 파일에 남긴다.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const THREAD = "thr-1";
// 이어 하면 그 대화의 ID로 알림을 보낸다.
let thread = THREAD;
const TURN = "turn-1";
const scenario = JSON.parse(readFileSync(process.env.FAKE_CODEX_SCENARIO, "utf8"));
const log = (entry) => appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params: { threadId: thread, ...params } });

let answered = 0;
let steers = 0;
let waiting = [];
let heldSteer = null;
const until = (test) =>
  new Promise((resolve) => {
    waiting.push({ test, resolve });
    wake();
  });
function wake() {
  const ready = waiting.filter(({ test }) => test());
  waiting = waiting.filter((entry) => !ready.includes(entry));
  for (const { resolve } of ready) resolve();
}

const turn = (fields) => ({ id: TURN, status: "completed", items: [], error: null, ...fields });

function threadResponse(params) {
  const sandbox = params.config?.sandbox_workspace_write ?? {};
  const response = {
    thread: { id: params.threadId ?? THREAD },
    model: params.model,
    approvalPolicy: params.approvalPolicy,
    approvalsReviewer: params.approvalsReviewer,
    sandbox: {
      type: "workspaceWrite",
      writableRoots: sandbox.writable_roots,
      networkAccess: false,
    },
  };
  const override = scenario.response ?? {};
  return {
    ...response,
    ...override,
    sandbox: { ...response.sandbox, ...(override.sandbox ?? {}) },
  };
}

function spawnGrandchild(holdStdout) {
  // Windows에서 detached가 아니면 부모가 죽을 때 저절로 꺼져, 트리를 끄는지 볼 수 없다.
  // Windows가 아니면 같은 프로세스 그룹에 있어야 그룹 종료가 닿는다.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    // stdout을 물려주면 부모가 죽어도 상대의 'close'가 오지 않는다.
    stdio: ["ignore", holdStdout ? "inherit" : "ignore", "ignore"],
    detached: process.platform === "win32",
    windowsHide: true,
  });
  child.unref();
  log({ event: "grandchild", pid: child.pid });
}

async function play(steps) {
  for (const step of steps) {
    if (step.spawn) spawnGrandchild(step.spawn === "hold");
    else if (step.stderr) {
      // 상대가 stderr를 읽지 않으면 여기서 더 나아가지 못한다.
      const text = `${"x".repeat(step.stderr)}\n${step.tail ?? ""}\n`;
      await new Promise((resolve) => process.stderr.write(text, resolve));
    } else if (step.request) send({ id: step.id, method: step.request, params: step.params });
    else if (step.notify) notify(step.notify, step.params);
    else if (step.answered) await until(() => answered >= step.answered);
    else if (step.steered) await until(() => steers >= step.steered);
    else if (step.completed) {
      const { threadId = thread, ...fields } = step.completed;
      send({ method: "turn/completed", params: { threadId, turn: turn(fields) } });
    } else if (step.exit !== undefined) {
      process.stdout.write("", () => process.exit(step.exit));
    }
  }
}

function onSteer(id) {
  const ok = { id, result: { turnId: TURN } };
  switch (scenario.steer) {
    case "error":
      send({ id, error: { code: -32600, message: "no active turn to steer" } });
      break;
    case "silent":
      break;
    case "exit":
      process.exit(1);
      break;
    case "late":
      // 첫 지시의 답은 두 번째 지시를 받았을 때에야 보낸다.
      if (heldSteer === null) heldSteer = ok;
      else {
        send(heldSteer);
        send(ok);
      }
      break;
    default:
      send(ok);
  }
}

function handle(message) {
  log({ in: message });
  const { id, method, params } = message;
  if (method === undefined) {
    answered++;
    return;
  }
  if (scenario.silent?.includes(method)) return;
  if (scenario.errors?.[method]) {
    send({ id, error: scenario.errors[method] });
    return;
  }
  switch (method) {
    case "initialize":
      send({ id, result: { userAgent: "fake", codexHome: process.env.CODEX_HOME } });
      break;
    case "initialized":
      break;
    case "model/list":
      send({
        id,
        result: {
          data: scenario.models ?? [
            { model: "gpt-6.2-sol", isDefault: false },
            { model: "gpt-6.3-astra", isDefault: true },
          ],
        },
      });
      break;
    case "thread/start":
    case "thread/resume":
      thread = params.threadId ?? THREAD;
      send({ id, result: threadResponse(params) });
      break;
    case "turn/start":
      // 서버의 요청 번호는 우리 번호와 겹친다. turn/start의 답보다 먼저 같은 번호로 묻는다.
      if (scenario.collide)
        send({ id, method: scenario.collide.method, params: scenario.collide.params });
      send({ id, result: { turn: turn({ status: "inProgress" }) } });
      void play(scenario.steps ?? []);
      break;
    case "turn/steer":
      steers++;
      onSteer(id);
      break;
    case "turn/interrupt":
      if (scenario.interrupt === "ignore") return;
      send({ id, result: {} });
      send({
        method: "turn/completed",
        params: { threadId: thread, turn: turn({ status: "interrupted" }) },
      });
      break;
    default:
      send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}

log({ event: "start", pid: process.pid });
createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line.trim() === "") return;
    handle(JSON.parse(line));
    wake();
  })
  .on("close", () => {
    log({ event: "stdin-end" });
    if (!scenario.stubborn) process.exit(0);
  });
if (scenario.stubborn) setInterval(() => {}, 1000);
