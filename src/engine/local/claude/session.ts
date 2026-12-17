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
import type { TurnInput, TurnOutcome } from "../driver.js";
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
  let killing: Promise<boolean> | undefined;
  let stopWaiting!: () => void;
  const forced = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  let steering = true;
  let stopped = true;
  let finished = false;
  let grace = false;
  let exitTimer: NodeJS.Timeout | undefined;
  let failure = "";
  let stderr = "";

  function onStderr(chunk: string) {
    stderr = (stderr + chunk).slice(-4000);
  }

  function stopSteering() {
    if (!steering) return;
    steering = false;
    input.onSteerable(null);
  }

  function kill() {
    clearTimeout(timer);
    killing ??= child ? killTree(child) : Promise.resolve(true);
    return killing;
  }

  // SDK 반복자가 종료를 통지하지 않아도 killTree의 시한 안에 돌려준다.
  function force() {
    if (finished || killing) return;
    stopSteering();
    void kill().then(stopWaiting);
  }

  function onExit() {
    // 자식이 파이프를 물고 있어도 이미 도착한 result를 읽을 시간만 준다.
    exitTimer = setTimeout(stopWaiting, 1000);
  }

  async function cancel() {
    clearTimeout(timer);
    stopSteering();
    prompt.discard();
    timer = setTimeout(force, 3000);
    try {
      const receipt = await query?.interrupt();
      if (receipt?.still_queued?.length) force();
    } catch {
      force();
    }
  }

  function closeInput() {
    stopSteering();
    if (events.expired) {
      force();
      prompt.close();
      return;
    }
    prompt.close();
    grace = true;
    timer = setTimeout(force, 5000);
  }

  function schedule() {
    if (signal.aborted || killing || finished) return;
    const ms = events.waitMs();
    if (grace && ms === 0 && !events.expired) return;
    clearTimeout(timer);
    grace = false;
    // 입력이 닫힌 직후 시작된 턴도 result까지 기다린다.
    if (ms !== null) timer = setTimeout(closeInput, ms);
  }

  async function run() {
    const effort = parseEffort(job.thinking);
    if (!effort.ok) {
      failure = effort.reason;
      return;
    }
    if (signal.aborted) return;
    const start = options.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const conversation = {
      id: input.conversationId ?? randomUUID(),
      resume: input.conversationId !== null,
    };
    const configDir = await realTarget(home);
    const permissions = permissionHandlers(
      { cwd: job.cwd, configDir, conversationId: conversation.id, grants },
      (r) => refusals.push(r),
    );
    const env = workerEnv({
      CLAUDE_CONFIG_DIR: home,
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      DISABLE_AUTOUPDATER: "1",
    });
    const sdk = buildOptions({
      job,
      grants,
      conversation,
      exe,
      env,
      permissions,
      effort: effort.effort,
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
    else
      input.onSteerable(async (instruction) => {
        if (!steering || signal.aborted) return false;
        const uuid = prompt.push(instruction.text);
        if (!uuid) return false;
        ids.set(uuid, instruction.id);
        events.sent(uuid);
        schedule();
        return true;
      });
    const iterator = query[Symbol.asyncIterator]();
    while (!finished) {
      const { done, value: message } = await iterator.next();
      if (finished || done) break;
      input.onRaw(JSON.stringify(message));
      events.accept(message);
      if (message.type === "system" && message.subtype === "init")
        input.onConversation(message.session_id);
      input.onProgress(events.progress);
      schedule();
    }
  }

  try {
    await Promise.race([run(), forced]);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    finished = true;
    signal.removeEventListener("abort", cancel);
    child?.off("exit", onExit);
    clearTimeout(exitTimer);
    stopSteering();
    const cleanup = kill();
    prompt.close();
    stopped = await cleanup;
    if (!stopped && child) {
      // 트리가 남더라도 파이프와 프로세스 핸들이 실행기를 붙들지 않게 한다.
      child.unref();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    child?.stderr.off("data", onStderr);
  }
  const result = events.finish([failure, stderr].filter(Boolean).join("\n"), stopped);
  const outcome = signal.aborted ? "cancelled" : result.ok ? "done" : "failed";
  let text = signal.aborted ? null : (result.text ?? null);
  let error = !signal.aborted && !result.ok ? result.error : null;
  if (!stopped) {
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
