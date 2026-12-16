// 린(Gemini) 드라이버. 전용 agy를 턴마다 새로 띄운다.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ModeCheck } from "../../types.js";
import type { TurnInput, TurnOutcome, WorkerDriver } from "../driver.js";
import { JobStore, readJson } from "../job-store.js";
import { isLocked } from "../lock.js";
import {
  AgyOutput,
  buildArgs,
  buildSettings,
  parseRefusals,
  promptLine,
  resolveModel,
} from "./protocol.js";
import { prepareWorkerHome } from "./worker-home.js";
import { findExecutableConfig, holdConfigDirs, isInside } from "./workspace.js";

export const GEMINI_PROVIDER = "gemini";
/** 권한 모드는 하나뿐이다. 작업 폴더 안은 자유롭고 밖은 샌드박스가 막는다. */
export const SANDBOX_MODE = "sandbox";

export class AgyDriver implements WorkerDriver {
  readonly provider = GEMINI_PROVIDER;
  private readonly store: JobStore;
  private readonly clisDir: string;

  constructor(private readonly companyHome: string) {
    this.store = new JobStore(companyHome);
    this.clisDir = join(companyHome, "clis", "agy");
  }

  async check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
    const version = await this.currentVersion();
    if (version !== null && (await isFile(this.exePath(version)))) return { ok: true, version };
    return {
      ok: false,
      reason: `린이 쓸 전용 agy가 ${this.clisDir}에 없습니다. PC의 저장소에서 npm run install:agy를 실행하세요.`,
    };
  }

  checkMode(mode?: string): ModeCheck {
    if (mode === undefined || mode === SANDBOX_MODE) return { ok: true, mode: SANDBOX_MODE };
    return {
      ok: false,
      reason: `gemini의 권한 모드는 "${SANDBOX_MODE}" 하나인데 "${mode}"를 받았습니다. mode를 빼고 다시 맡기세요.`,
    };
  }

  async checkWorkspace(cwd: string): Promise<string | null> {
    // 전용 설정과 실행 파일을 고칠 수 있으면 다음 작업이 샌드박스 밖에서 실행된다.
    // 짧은 이름(RUNNER~1)이나 링크로 적은 경로도 같은 폴더로 알아보게 둘 다 실제 경로로 비교한다.
    const [home, folder] = (await Promise.all(
      [this.companyHome, cwd].map((path) => realpath(path).catch(() => path)),
    )) as [string, string];
    if (isInside(folder, home) || isInside(home, folder)) {
      return `작업 폴더 "${cwd}"에 이 서버의 설정 폴더(${home})가 들어 있거나 그 안에 있습니다. 실제로 일할 프로젝트 폴더를 cwd로 주세요.`;
    }
    const found = await findExecutableConfig(cwd);
    if (found.length === 0) return null;
    return `작업 폴더에 샌드박스 밖에서 실행될 수 있는 agy 설정이 있어 린을 시작하지 않았습니다: ${found.slice(0, 5).join(", ")}. 내용을 확인해 필요 없으면 지우거나 옮기고, 필요한 파일이면 다른 공급자에게 맡기세요.`;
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

    if ((await realpath(job.cwd).catch(() => null)) !== job.cwd) {
      return fail(
        `작업 폴더 "${job.cwd}"가 없어졌거나 다른 곳으로 옮겨졌습니다. 지금 경로로 새로 맡기세요.`,
      );
    }
    const unsafe = await this.checkWorkspace(job.cwd);
    if (unsafe !== null) return fail(unsafe);
    const exe = await this.exeFor(job.cliVersion);
    if (!exe.ok) return fail(exe.reason);
    const home = await prepareWorkerHome(this.companyHome);
    const refusalsFile = join(this.store.dir(job.id), `refusals-${randomUUID()}.jsonl`);

    const settings = buildSettings(job.cwd, grants, await ownCodeInside(job.cwd));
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
          env: {
            ...process.env,
            USERPROFILE: home,
            AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            // 없으면 샌드박스 안 PowerShell이 작업 폴더에 Microsoft 폴더를 만든다(실측).
            PSModuleAnalysisCachePath: join(tmpdir(), "vc-ps-module-cache"),
            VC_GRANTS: JSON.stringify({ folders: grants.folders }),
            VC_REFUSALS: refusalsFile,
          },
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
    const conversationId = output.conversationId ?? input.conversationId;
    const result = output.finish(stderr);
    if (result.ok) {
      return { outcome: "done", conversationId, text: result.text, error: null, refusals };
    }
    if (signal.aborted) {
      return { outcome: "cancelled", conversationId, text: null, error: null, refusals };
    }
    return { outcome: "failed", conversationId, text: null, error: result.error, refusals };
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

  private exePath(version: string): string {
    return join(this.clisDir, version, "agy.exe");
  }

  private async currentVersion(): Promise<string | null> {
    const file = join(this.clisDir, "current.json");
    const current = await readJson<{ version?: unknown }>(file).catch(() => null);
    const version = current?.version;
    return typeof version === "string" && /^[\w.-]+$/.test(version) ? version : null;
  }

  /** 작업은 맡길 때의 버전으로 끝까지 돈다. 그 버전이 지워졌으면 지금 버전을 쓴다. */
  private async exeFor(
    version: string | null,
  ): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
    if (version !== null && (await isFile(this.exePath(version)))) {
      return { ok: true, path: this.exePath(version) };
    }
    const current = await this.check();
    return current.ok ? { ok: true, path: this.exePath(current.version) } : current;
  }
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() ?? false;
}

/**
 * 이 저장소 자체를 린에게 맡길 때, 서버와 실행기가 곧바로 실행하는 파일은 못 고치게 한다.
 * 고칠 수 있으면 다음 턴의 실행기가 샌드박스 밖에서 그 코드를 돌린다. 소스는 그대로 고칠 수 있다.
 */
async function ownCodeInside(cwd: string): Promise<string[]> {
  const codeRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const paths = [codeRoot, join(dirname(codeRoot), "node_modules")];
  const inside: string[] = [];
  for (const path of paths) {
    const real = await realpath(path).catch(() => null);
    if (real !== null && isInside(cwd, real)) inside.push(real);
  }
  return inside;
}
