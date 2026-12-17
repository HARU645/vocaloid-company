// 턴 하나 동안의 claude. 띄우고, 메시지를 읽고, 입력을 닫고, 자식까지 정리한다.

import { randomUUID } from "node:crypto";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { realTarget } from "../../../paths.js";
import type { Refusal } from "../../types.js";
import {
  type CliProcess,
  killTree,
  killTreeWarning,
  type LaunchCli,
  workerEnv,
} from "../cli-process.js";
import type { LiveInstruction, TurnInput, TurnOutcome } from "../driver.js";
import { buildOptions, parseEffort, turnPrompt } from "./options.js";
import { permissionHandlers } from "./permissions.js";
import { TurnEvents } from "./turn-events.js";
import { UserInput } from "./user-input.js";

export type QueryFn = (params: { prompt: UserInput; options: Options }) => Query;

export interface SessionOptions {
  exe: string;
  /** CLAUDE_CONFIG_DIR */
  home: string;
  launch: LaunchCli;
  /** 생략하면 SDK의 query. SDK가 커서 턴을 돌릴 때 불러온다 */
  query?: QueryFn;
}

/** 검사를 마친 입력을 받는다. 던지지 않고 실패는 failed로 돌려준다. */
export async function runSession(input: TurnInput, options: SessionOptions): Promise<TurnOutcome> {
  const { job, signal, grants } = input;
  const { home, exe, launch } = options;
  const prompt = new UserInput();
  const events = new TurnEvents();
  const ids = new Map<string, string>();
  const refusals: Refusal[] = [];
  let query: Query | undefined;
  let child: CliProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let phase: "running" | "closing" | "killing" = "running";
  let exitTimer: NodeJS.Timeout | undefined;
  let stderr = "";
  let failure = "";
  let end!: () => void;
  const deadline = new Promise<void>((resolve) => {
    end = resolve;
  });

  function onStderr(chunk: string) {
    stderr = (stderr + chunk).slice(-4000);
  }

  function onExit() {
    // 자식이 파이프를 물고 있어도 이미 도착한 result를 읽을 시간만 준다.
    exitTimer = setTimeout(end, 1000);
  }

  async function run() {
    const effort = parseEffort(job.thinking);
    if (!effort.ok) throw new Error(effort.reason);
    const start = options.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const conversation = {
      id: input.conversationId ?? randomUUID(),
      resume: input.conversationId !== null,
    };
    const configDir = await realTarget(home);
    const sdk = buildOptions({
      job,
      grants,
      conversation,
      exe,
      effort: effort.effort,
      env: workerEnv({
        CLAUDE_CONFIG_DIR: home,
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        DISABLE_AUTOUPDATER: "1",
      }),
      permissions: permissionHandlers(
        { cwd: job.cwd, configDir, conversationId: conversation.id, grants },
        (refusal) => refusals.push(refusal),
      ),
      spawn: ({ command, args, cwd, env }) => {
        child = launch({ exe: command, args, cwd: cwd ?? job.cwd, env });
        child.stderr.setEncoding("utf8").on("data", onStderr);
        child.stderr.on("error", () => undefined);
        child.once("exit", onExit);
        return child;
      },
    });
    if (signal.aborted) return;
    prompt.push(turnPrompt(input.prompt, grants));
    query = start({ prompt, options: sdk });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else input.onSteerable(steer);
    // SDK가 끝을 알리지 않아도 중단과 종료의 시한을 지킨다.
    await Promise.race([read(query), deadline]);
  }

  async function steer(instruction: LiveInstruction) {
    if (phase !== "running" || signal.aborted) return false;
    const uuid = prompt.push(instruction.text);
    if (!uuid) return false;
    ids.set(uuid, instruction.id);
    events.sent(uuid);
    schedule();
    return true;
  }

  async function read(stream: Query) {
    for await (const message of stream) {
      if (phase === "killing") return;
      input.onRaw(JSON.stringify(message));
      events.accept(message);
      if (message.type === "system" && message.subtype === "init")
        input.onConversation(message.session_id);
      input.onProgress(events.progress);
      schedule();
    }
  }

  function stopSteering() {
    if (phase !== "running") return;
    phase = "closing";
    input.onSteerable(null);
  }

  function schedule() {
    if (signal.aborted || phase === "killing") return;
    const plan = events.endPlan();
    // 입력을 닫은 뒤 새 턴이 시작되면 5초 시한을 풀고 그 답변까지 기다린다.
    if (!plan) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    if (phase === "closing" && timer && plan.ms === 0 && !plan.notice) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (plan.notice) return end();
      stopSteering();
      prompt.close();
      timer = setTimeout(end, 5000);
    }, plan.ms);
  }

  function cancel() {
    stopSteering();
    prompt.discard();
    clearTimeout(timer);
    timer = setTimeout(end, 3000);
    void query?.interrupt().then(end, end);
  }

  try {
    if (!signal.aborted) await run();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  stopSteering();
  phase = "killing";
  signal.removeEventListener("abort", cancel);
  child?.off("exit", onExit);
  clearTimeout(timer);
  clearTimeout(exitTimer);
  // 중단할 때는 부모가 살아 있는 동안 자식까지 찾아야 한다.
  const cleanup = child ? killTree(child) : true;
  prompt.close();
  const confirmed = await cleanup;
  child?.stderr.off("data", onStderr);
  if (!confirmed && child) {
    child.unref();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  const result = events.finish([failure, stderr].filter(Boolean).join("\n"), confirmed);
  const outcome = signal.aborted ? "cancelled" : result.ok ? "done" : "failed";
  let text = signal.aborted ? null : (result.text ?? null);
  let error = !signal.aborted && !result.ok ? result.error : null;
  if (!confirmed) {
    const warning = killTreeWarning(child?.pid);
    if (outcome === "done") {
      text = [text, warning].filter(Boolean).join("\n\n");
    } else error = [error, warning].filter(Boolean).join("\n\n");
  }
  return {
    outcome,
    conversationId: events.conversationId ?? input.conversationId,
    text,
    error,
    edited: [...events.edited],
    refusals,
    unconfirmed: events.unconfirmed().flatMap((uuid) => ids.get(uuid) ?? []),
  };
}
