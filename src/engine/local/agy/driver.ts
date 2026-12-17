// 린(Gemini) 드라이버. 전용 agy를 턴마다 새로 띄운다.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isInside } from "../../../paths.js";
import type { Grants, ModeCheck, TokenUsage } from "../../types.js";
import { workerEnv } from "../cli-process.js";
import { blockedReason } from "../cli-versions.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { homeOverlapReason, movedReason, ownCode, unsafeWriteReason } from "../folders.js";
import { JobStore } from "../job-store.js";
import { isLocked } from "../lock.js";
import {
  AgyOutput,
  buildArgs,
  buildSettings,
  parseEdits,
  parseRefusals,
  promptLine,
  readUsage,
  resolveModel,
} from "./protocol.js";
import { AgyVersions, type CurrentVersion } from "./versions.js";
import { ownOutputDir, prepareWorkerHome } from "./worker-home.js";
import { findExecutableConfig, findGitDirs, holdConfigDirs } from "./workspace.js";

export const GEMINI_PROVIDER = "gemini";
/** 권한 모드는 하나뿐이다. 작업 폴더 안은 자유롭고 밖은 샌드박스가 막는다. */
export const SANDBOX_MODE = "sandbox";

export class AgyDriver implements WorkerDriver {
  usageReader(): (line: string) => TokenUsage | null {
    return (line) => readUsage(line);
  }

  readonly provider = GEMINI_PROVIDER;
  readonly liveSteer = false;
  readonly stallAfterMs = 10 * 60_000;
  private readonly store: JobStore;
  private readonly versions: AgyVersions;

  constructor(
    private readonly companyHome: string,
    /** 자기 시험은 멈춘 버전도 돌려 봐야 풀 수 있다 */
    private readonly options: { ignoreBlock?: boolean } = {},
  ) {
    this.store = new JobStore(companyHome);
    this.versions = new AgyVersions(companyHome);
  }

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    return this.usable(await this.versions.current());
  }

  checkMode(mode?: string): ModeCheck {
    if (mode === undefined || mode === SANDBOX_MODE) return { ok: true, mode: SANDBOX_MODE };
    return {
      ok: false,
      reason: `gemini의 권한 모드는 "${SANDBOX_MODE}" 하나인데 "${mode}"를 받았습니다. mode를 빼고 다시 맡기세요.`,
    };
  }

  async checkWorkspace(cwd: string): Promise<string | null> {
    const overlap = await homeOverlapReason(this.companyHome, cwd);
    if (overlap !== null) return overlap;
    const found = await findExecutableConfig(cwd);
    if (found.length === 0) return null;
    return `작업 폴더에 샌드박스 밖에서 실행될 수 있는 agy 설정이 있어 린을 시작하지 않았습니다: ${found.slice(0, 5).join(", ")}. 내용을 확인해 필요 없으면 지우거나 옮기고, 필요한 파일이면 다른 공급자에게 맡기세요.`;
  }

  /** 읽기는 막지 않는다. 쓰기로 열면 린이 샌드박스 밖에서 도는 파일을 고칠 수 있는 곳만 거절한다. */
  checkGrants(grants: Grants): Promise<string | null> {
    return unsafeWriteReason(this.companyHome, grants, { protectsSubfolders: true });
  }

  async runTurn(input: TurnInput): Promise<TurnOutcome> {
    const { job, grants, signal } = input;
    const fail = (error: string): TurnOutcome => ({
      outcome: "failed",
      conversationId: input.conversationId,
      text: null,
      error,
      refusals: [],
    });

    const unsafe =
      (await movedReason(job.cwd)) ??
      (await this.checkWorkspace(job.cwd)) ??
      (await this.checkGrants(grants));
    if (unsafe !== null) return fail(unsafe);
    const exe = await this.exeFor(job.cliVersion);
    if (!exe.ok) return fail(exe.reason);
    const home = await prepareWorkerHome(this.companyHome);
    const turn = randomUUID();
    const refusalsFile = join(this.store.dir(job.id), `refusals-${turn}.jsonl`);
    const editsFile = join(this.store.dir(job.id), `edits-${turn}.jsonl`);
    const ownOutputFile = join(this.store.dir(job.id), `own-output-${turn}.txt`);
    // 훅은 도구 호출 때마다 읽는다. agy는 첫 도구 호출 전에 대화 ID를 알린다(실측).
    // 훅이 쓰는 도중의 빈 파일을 읽지 않게 임시 파일을 옮겨 놓는다. 같은 ID는 다시 쓰지 않는다.
    let opened: string | null = null;
    const openOwnOutput = (conversationId: string) => {
      if (conversationId === opened) return;
      writeFileSync(`${ownOutputFile}.tmp`, ownOutputDir(home, conversationId));
      renameSync(`${ownOutputFile}.tmp`, ownOutputFile);
      opened = conversationId;
    };
    if (input.conversationId !== null) openOwnOutput(input.conversationId);

    const settings = buildSettings(job.cwd, grants, await protectedPaths(job.cwd, grants));
    const model = resolveModel(job.model, job.thinking);
    const args = buildArgs({ model, settings, conversationId: input.conversationId });
    const output = new AgyOutput();
    const release = await holdConfigDirs(job.cwd, () => this.othersIn(job.id, job.cwd));
    let stderr = "";
    try {
      if (signal.aborted) return { ...fail(""), outcome: "cancelled", error: null };
      await new Promise<void>((resolve, reject) => {
        const child = spawn(exe.path, args, {
          cwd: job.cwd,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: workerEnv({
            USERPROFILE: home,
            AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            // 없으면 샌드박스 안 PowerShell이 작업 폴더에 Microsoft 폴더를 만든다(실측).
            PSModuleAnalysisCachePath: join(tmpdir(), "vc-ps-module-cache"),
            VC_GRANTS: JSON.stringify({ folders: grants.folders }),
            VC_REFUSALS: refusalsFile,
            VC_EDITS: editsFile,
            VC_OWN_OUTPUT: ownOutputFile,
          }),
        });
        // agy만 꺼도 agy가 띄운 명령이 함께 꺼진다(실측).
        const stop = () => child.kill();
        signal.addEventListener("abort", stop, { once: true });
        child.once("error", reject);
        child.once("close", () => {
          signal.removeEventListener("abort", stop);
          resolve();
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (stderr.length < 4000) stderr += chunk;
        });
        createInterface({ input: child.stdout }).on("line", (line) => {
          input.onRaw(line);
          const known = output.conversationId;
          output.push(line);
          if (output.conversationId !== null && output.conversationId !== known) {
            openOwnOutput(output.conversationId);
            input.onConversation(output.conversationId);
          }
          input.onProgress(output.progress);
        });
        // agy가 지시문을 받기 전에 꺼지면 쓰기가 실패한다. 이유는 결과 판정에서 나온다.
        child.stdin.on("error", () => undefined);
        const systemPrompt = input.conversationId === null ? job.systemPrompt : null;
        child.stdin.end(promptLine(input.prompt, systemPrompt));
        if (signal.aborted) stop();
      });
    } catch (error) {
      return fail(
        `agy를 실행하지 못했습니다(${error instanceof Error ? error.message : String(error)}). PC의 저장소에서 npm run install:agy를 다시 실행하세요.`,
      );
    } finally {
      await release();
    }
    if (stderr !== "") input.onRaw(JSON.stringify({ event: "stderr", text: stderr }));

    const refusals = parseRefusals(await readFile(refusalsFile, "utf8").catch(() => ""));
    const edited = parseEdits(await readFile(editsFile, "utf8").catch(() => ""));
    const conversationId = output.conversationId ?? input.conversationId;
    const result = output.finish(stderr);
    if (result.ok) {
      return { outcome: "done", conversationId, text: result.text, error: null, refusals, edited };
    }
    if (signal.aborted) {
      return { outcome: "cancelled", conversationId, text: null, error: null, refusals, edited };
    }
    return { outcome: "failed", conversationId, text: null, error: result.error, refusals, edited };
  }

  /** 같은 폴더에서 도는 다른 작업이 있는지. 확인하지 못하면 있다고 본다. */
  private async othersIn(jobId: string, cwd: string): Promise<boolean> {
    try {
      for (const id of await this.store.listJobIds()) {
        if (id === jobId || (await this.store.readState(id))?.state !== "running") continue;
        if ((await this.store.readJob(id))?.cwd === cwd && (await isLocked(id))) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  private usable(
    current: CurrentVersion | null,
  ): { ok: true; version: string } | { ok: false; reason: string } {
    if (current === null) {
      return {
        ok: false,
        reason: `린이 쓸 전용 agy가 ${this.versions.dir}에 없습니다. PC의 저장소에서 npm run install:agy를 실행하세요.`,
      };
    }
    const blocked = this.options.ignoreBlock ? null : blockedReason("agy", "린", current);
    return blocked === null
      ? { ok: true, version: current.version }
      : { ok: false, reason: blocked };
  }

  /** 멈춘 버전이면 이어 하기도 막는다. */
  private async exeFor(
    version: string | null,
  ): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
    const use = await this.versions.forJob(version);
    const checked = this.usable(use);
    return checked.ok ? { ok: true, path: this.versions.exePath(checked.version) } : checked;
  }
}

/** 쓸 수 있는 폴더 안에서도 고치면 안 되는 곳. 고칠 수 있으면 나중에 샌드박스 밖에서 실행된다. */
export async function protectedPaths(cwd: string, grants: Grants): Promise<string[]> {
  const roots = [cwd, ...grants.folders.filter((f) => f.access === "write").map((f) => f.path)];
  const own = (await ownCode()).filter((path) => roots.some((root) => isInside(root, path)));
  const gitDirs = (await Promise.all(roots.map((root) => findGitDirs(root)))).flat();
  return [...new Set([...own, ...gitDirs])];
}
