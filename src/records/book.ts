// 인사 기록부 파일. 판정과 채택을 한 줄씩 덧붙이기만 한다. 작업 폴더는 30일 뒤 지워지므로 작업 정보를 줄마다 함께 남긴다.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as z from "zod";
import { isMissing } from "../engine/local/job-store.js";

export const GRADES = ["A", "B", "C", "F"] as const;
export type Grade = (typeof GRADES)[number];

export const EVALUATOR_KINDS = ["user", "conductor", "worker", "self"] as const;
export type EvaluatorKind = (typeof EVALUATOR_KINDS)[number];

const snapshotSchema = z.object({
  provider: z.string(),
  model: z.string().nullable(),
  cli_version: z.string().nullable(),
  role: z.string().nullable(),
  title: z.string().nullable(),
});

const gradeSchema = z.object({
  type: z.literal("grade"),
  job_id: z.string(),
  grade: z.enum(GRADES),
  by: z.string(),
  by_kind: z.enum(EVALUATOR_KINDS),
  comment: z.string().nullable(),
  at: z.string(),
  job: snapshotSchema,
});

const adoptedSchema = z.object({
  type: z.literal("adopted"),
  job_id: z.string(),
  commit: z.string(),
  files: z.number(),
  at: z.string(),
  job: snapshotSchema,
});

const entrySchema = z.discriminatedUnion("type", [gradeSchema, adoptedSchema]);

export type JobSnapshot = z.infer<typeof snapshotSchema>;
export type GradeEntry = z.infer<typeof gradeSchema>;
export type AdoptedEntry = z.infer<typeof adoptedSchema>;
export type RecordEntry = z.infer<typeof entrySchema>;

export function recordsPath(home: string): string {
  return join(home, "records.jsonl");
}

export class RecordBook {
  readonly path: string;

  constructor(home: string) {
    this.path = recordsPath(home);
  }

  async append(entry: RecordEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(entry)}\n`);
  }

  /** 깨진 줄 하나 때문에 나머지 기록을 버리지 않는다. */
  async read(): Promise<{ entries: RecordEntry[]; skipped: number }> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if (isMissing(error)) return { entries: [], skipped: 0 };
      throw error;
    }
    const entries: RecordEntry[] = [];
    let skipped = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const parsed = entrySchema.safeParse(parseJson(line));
      if (parsed.success) entries.push(parsed.data);
      else skipped++;
    }
    return { entries, skipped };
  }
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
