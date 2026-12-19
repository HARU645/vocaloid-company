// 작업 폴더 읽기와 쓰기. 여러 서버와 실행기가 같은 폴더를 보므로 파일은 항상 통째로 바꿔 넣는다.
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type {
  ApprovalAnswer,
  Grants,
  JobNotice,
  PendingApproval,
  Progress,
  Refusal,
} from "../types.js";

export const COMPANY_HOME_ENV = "VOCALOID_HOME";

const answerSchema = z.object({
  request_id: z.string(),
  decision: z.enum(["allow", "deny"]),
  reason: z.string().nullable(),
});

const JOB_ID = /^vc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface JobRecord {
  id: string;
  provider: string;
  model: string | null;
  thinking: string | null;
  mode: string | null;
  cwd: string;
  systemPrompt: string | null;
  title: string | null;
  /** 역할로 맡긴 일의 역할 이름. M14 이전 작업에는 없다 */
  role?: string | null;
  /** 한 번에 함께 맡긴 일의 묶음 ID. 알림을 묶는 데 쓴다. 따로 맡긴 일과 M17 이전 작업에는 없다 */
  batch?: string | null;
  cliVersion: string | null;
  createdAt: string;
  /** 맡길 때 열어 준 것 */
  grants: Grants;
}

export interface ApprovalRecord {
  id: string;
  decision: ApprovalAnswer["decision"];
  /** 처리한 답의 inbox 파일 이름. 시한 만료면 null */
  by: string | null;
}

export interface JobStateFile {
  state: "running" | "done" | "failed" | "cancelled";
  conversationId: string | null;
  text: string | null;
  error: string | null;
  progress: Progress;
  refusals: Refusal[];
  grants: Grants;
  /** 지금까지 파일 도구로 고친 파일. M7 이전 작업에는 없다 */
  edited?: string[];
  /** 답을 기다리는 승인 요청. state는 running으로 두고, 밖에 보이는 needs_permission은 LocalEngine이 정한다. M9 이전 작업에는 없다 */
  approvals?: PendingApproval[];
  decisions?: ApprovalRecord[];
  /** 드라이버가 도는 중에 받았다고 확인한 지시 이름 */
  delivered?: string[];
  /**
   * 마지막 턴이 가져간 inbox 파일 이름. done으로 옮기기 전에 죽어도 새 지시로 다시 읽지 않게 남긴다.
   * 도는 중 지시는 CLI에 넘기기 전에 먼저 여기 적는다.
   */
  taken: string[];
  /** 앞 턴에 들어갔는지 모르는 지시. 다음 턴에 그 사실을 밝히고 다시 보낸다. M9 이전 작업에는 없다 */
  uncertain?: string[];
  droppedInstructions: number;
  /** 최근 턴 오류 5개. 다음 턴이 error를 덮어써도 원인을 볼 수 있게 남긴다. M13 이전 작업에는 없다 */
  errors?: { at: string; message: string }[];
  /** 이 턴을 시작한 시각. 아래 넷은 M14 이전 작업에는 없다 */
  turnStartedAt?: string;
  /** 실행기 생존 신호. 턴 시작과 30초마다 쓴다 */
  heartbeatAt?: string;
  /** 이 턴에서 멈춤으로 판정한 시각 */
  stalledAt?: string | null;
  /** 이 턴에 알림으로 넘긴 이벤트 */
  notified?: JobNotice["event"][];
  /** 마지막으로 done이 된 턴의 길이 */
  lastTurnMs?: number;
  updatedAt: string;
}

export interface InboxEntry {
  name: string;
  kind: "prompt" | "cancel" | "answer";
}

export function resolveCompanyHome(env: NodeJS.ProcessEnv = process.env): string {
  // 실행기는 다른 폴더에서 뜨므로 상대 경로를 그대로 넘기면 서로 다른 곳을 본다.
  return resolve(env[COMPANY_HOME_ENV]?.trim() || join(homedir(), ".vocaloid-company"));
}

export function newJobId(): string {
  return `vc-${randomUUID()}`;
}

let sequence = 0;

export class JobStore {
  readonly jobsDir: string;

  constructor(readonly home: string) {
    this.jobsDir = join(home, "jobs");
  }

  /** ID가 경로가 되므로 형식이 맞는 것만 받는다. */
  dir(jobId: string): string {
    if (!JOB_ID.test(jobId)) throw new Error(`작업 ID 형식이 아닙니다: ${jobId}`);
    return join(this.jobsDir, jobId);
  }

  async create(job: JobRecord, firstPrompt: string): Promise<void> {
    const dir = this.dir(job.id);
    await mkdir(join(dir, "inbox"), { recursive: true });
    await mkdir(join(dir, "done"), { recursive: true });
    await this.addPrompt(job.id, firstPrompt);
    // job.json이 있어야 작업으로 보이므로 마지막에 쓴다.
    await writeJson(join(dir, "job.json"), job);
  }

  async readJob(jobId: string): Promise<JobRecord | null> {
    if (!JOB_ID.test(jobId)) return null;
    return readJson<JobRecord>(join(this.dir(jobId), "job.json"));
  }

  async readState(jobId: string): Promise<JobStateFile | null> {
    const state = await readJson<JobStateFile>(join(this.dir(jobId), "state.json"));
    return state && { approvals: [], uncertain: [], decisions: [], delivered: [], ...state };
  }

  writeState(jobId: string, state: JobStateFile): Promise<void> {
    return writeJson(join(this.dir(jobId), "state.json"), state);
  }

  /** 열어 줄 것은 지시와 한 파일에 담는다. 따로 넣으면 하나만 처리되거나 하나만 중단될 수 있다. */
  addPrompt(jobId: string, text: string, grants?: Grants): Promise<string> {
    return this.add(jobId, "prompt", { text, ...(grants ? { grants } : {}) });
  }

  addCancel(jobId: string): Promise<string> {
    return this.add(jobId, "cancel", {});
  }

  /** 승인 요청에 대한 답. inbox 종류는 "answer"다. */
  addAnswer(jobId: string, answer: ApprovalAnswer): Promise<string> {
    const { requestId, decision, reason } = answer;
    return this.add(jobId, "answer", { request_id: requestId, decision, reason });
  }

  async readAnswer(jobId: string, name: string): Promise<ApprovalAnswer | null> {
    const raw = await readJson<unknown>(join(this.dir(jobId), "inbox", name)).catch(
      (error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      },
    );
    const parsed = answerSchema.safeParse(raw);
    if (!parsed.success) return null;
    const { request_id, decision, reason } = parsed.data;
    return { requestId: request_id, decision, reason };
  }

  async readPrompt(jobId: string, name: string): Promise<string> {
    const message = await readJson<{ text: string }>(join(this.dir(jobId), "inbox", name));
    return message?.text ?? "";
  }

  async readGrants(jobId: string, name: string): Promise<Grants | null> {
    const message = await readJson<{ grants?: Grants }>(join(this.dir(jobId), "inbox", name));
    return message?.grants ?? null;
  }

  /** inbox에 남은 파일. 이름에 시각이 있어 이름순이 보낸 순서다. */
  async inbox(jobId: string): Promise<InboxEntry[]> {
    const names = await readdir(join(this.dir(jobId), "inbox")).catch(emptyIfMissing);
    return names.sort().flatMap((name): InboxEntry[] => {
      if (name.endsWith("-prompt.json")) return [{ name, kind: "prompt" }];
      if (name.endsWith("-cancel.json")) return [{ name, kind: "cancel" }];
      if (name.endsWith("-answer.json")) return [{ name, kind: "answer" }];
      return [];
    });
  }

  async archive(jobId: string, names: readonly string[]): Promise<void> {
    const dir = this.dir(jobId);
    for (const name of names) {
      await retry(() => rename(join(dir, "inbox", name), join(dir, "done", name))).catch(
        (error: unknown) => {
          if (!isMissing(error)) throw error;
        },
      );
    }
  }

  /** 지휘자가 끝난 턴의 결과를 받아 갔다고 남긴다. 그 턴의 updatedAt으로 어느 턴인지 가린다. */
  markCollected(jobId: string, updatedAt: string): Promise<void> {
    return writeJson(join(this.dir(jobId), "collected.json"), { updatedAt });
  }

  async collectedTurn(jobId: string): Promise<string | null> {
    const seen = await readJson<{ updatedAt?: string }>(join(this.dir(jobId), "collected.json"));
    return seen?.updatedAt ?? null;
  }

  /** 이름 하나를 한 번만 차지한다. 여러 실행기가 같은 알림을 한 번만 보내게 할 때 쓴다. */
  async claim(jobId: string, name: string): Promise<boolean> {
    try {
      await writeFile(join(this.dir(jobId), `${name}.claim`), "", { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  async appendEvent(jobId: string, line: string): Promise<void> {
    await appendFile(join(this.dir(jobId), "events.jsonl"), `${line}\n`);
  }

  async listJobIds(): Promise<string[]> {
    const names = await readdir(this.jobsDir).catch(emptyIfMissing);
    return names.filter((name) => JOB_ID.test(name));
  }

  /** 지우는 사이 들어온 지시를 잃지 않게, 먼저 이름을 바꿔 새 지시를 막고 남은 지시가 없을 때만 지운다. */
  async remove(jobId: string): Promise<void> {
    const dir = this.dir(jobId);
    const retired = join(this.jobsDir, `removing-${jobId}`);
    await rename(dir, retired);
    const left = await readdir(join(retired, "inbox")).catch(emptyIfMissing);
    if (left.some((name) => !name.endsWith("-answer.json"))) await rename(retired, dir);
    else await rm(retired, { recursive: true, force: true });
  }

  private async add(jobId: string, kind: InboxEntry["kind"], body: object): Promise<string> {
    // 같은 1ms 안에 넣은 것도 순서가 남도록 프로세스 안 번호를 붙인다.
    const order = `${String(Date.now()).padStart(14, "0")}-${String(sequence++ % 1e6).padStart(6, "0")}`;
    const name = `${order}-${randomUUID()}-${kind}.json`;
    await writeJson(join(this.dir(jobId), "inbox", name), body);
    return name;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeWhole(path, JSON.stringify(value, null, 2));
}

/** 임시 이름으로 쓰고 이름을 바꿔 넣는다. 읽는 쪽이 반쯤 쓴 파일을 보지 않는다. */
export async function writeWhole(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await retry(() => writeFile(temp, content));
    await retry(() => rename(temp, path));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await retry(() => readFile(path, "utf8"))) as T;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Windows에서는 다른 프로세스가 읽는 중인 파일을 바꾸면 잠깐 실패한다. */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 + attempt * 5));
    }
  }
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function emptyIfMissing(error: unknown): string[] {
  if (isMissing(error)) return [];
  throw error;
}
