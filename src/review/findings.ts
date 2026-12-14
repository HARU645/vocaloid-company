// 같은 일을 맡은 일꾼들의 지적 목록 형식, 해석, 묶기. 엔진과 MCP를 모르는 순수 함수만 둔다.
import * as z from "zod";

export type Severity = "high" | "medium" | "low";

export interface Finding {
  file: string | null;
  line: number | null;
  severity: Severity;
  content: string;
}

export type ParseResult = { ok: true; findings: Finding[] } | { ok: false; reason: string };

export interface WorkerReport {
  jobId: string;
  cwd: string | null;
  findings: Finding[];
}

export interface GroupItem {
  jobId: string;
  file: string | null;
  line: number | null;
  severity: Severity;
  content: string;
}

export interface FindingGroup {
  /** 정규화한 경로. 위치 없는 지적이면 null */
  file: string | null;
  lineFrom: number | null;
  lineTo: number | null;
  /** 묶음에 지적을 넣은 서로 다른 jobId 수 */
  reporters: number;
  /** 묶음 안 가장 높은 심각도 */
  severity: Severity;
  /** file은 일꾼이 적은 원문 그대로 */
  items: GroupItem[];
}

export const DEFAULT_LINE_WINDOW = 3;

export const FINDINGS_INSTRUCTION = [
  "답변 형식 (반드시 지킨다)",
  "",
  "답변 맨 끝에 찾은 문제를 아래 형식의 코드 블록 하나로 적는다. 이 블록은 프로그램이 읽으므로 형식이 어긋나면 지적 전체가 버려진다.",
  "",
  "```findings",
  "[",
  '  {"file": "src/mcp/wait.ts", "line": 40, "severity": "high", "content": "문제 설명"}',
  "]",
  "```",
  "",
  "- 코드 블록의 언어 표시는 정확히 findings로 쓴다.",
  "- 블록 안은 JSON 배열 하나다. 주석이나 설명을 섞지 않는다.",
  "- 문제를 찾지 못했으면 빈 배열 []을 적는다. 블록을 빼지 않는다.",
  "- 블록 뒤에는 아무것도 쓰지 않는다. 설명은 블록 앞에 쓴다.",
  "- 항목의 필드:",
  "",
  "| 필드 | 형식 | 필수 |",
  "| --- | --- | --- |",
  "| file | 문자열 또는 null. 작업 폴더 기준 상대 경로를 권장한다. 특정 파일의 문제가 아니면 null | 아니오 |",
  "| line | 1 이상의 정수 또는 null. 줄을 짚을 수 없으면 null | 아니오 |",
  '| severity | "high", "medium", "low" 중 하나 | 예 |',
  "| content | 비어 있지 않은 문자열. 무엇이 왜 문제인지 적는다 | 예 |",
].join("\n");

const OPEN_LINE = /^\s*```findings\s*$/;
const CLOSE_LINE = /^\s*```\s*$/;

const itemSchema = z.object({
  file: z.string().nullish(),
  line: z.number().int().min(1).nullish(),
  severity: z.enum(["high", "medium", "low"]),
  content: z.string().trim().min(1),
});

const FIELD_RULES: Record<string, string> = {
  file: "file은 문자열 또는 null이어야 합니다",
  line: "line은 1 이상의 정수 또는 null이어야 합니다",
  severity: 'severity는 "high", "medium", "low" 중 하나여야 합니다',
  content: "content는 빈 문자열이 아닌 문자열이어야 합니다",
};

/** 답변의 마지막 findings 블록을 읽는다. 항목 하나라도 형식을 어기면 전체를 실패로 본다. */
export function parseFindings(text: string): ParseResult {
  const block = lastFindingsBlock(text);
  if (block === null) return { ok: false, reason: "답변 끝에 findings 블록이 없습니다." };
  if (block.closed === false) {
    return { ok: false, reason: "findings 블록이 ```으로 닫히지 않았습니다." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(block.body);
  } catch {
    return { ok: false, reason: "findings 블록의 내용이 올바른 JSON이 아닙니다." };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "findings 블록의 내용이 JSON 배열이 아닙니다." };
  }

  const findings: Finding[] = [];
  for (const [index, raw] of parsed.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, reason: `findings 블록의 index ${index} 항목이 객체가 아닙니다.` };
    }
    const item = itemSchema.safeParse(raw);
    if (!item.success) {
      const field = String(item.error.issues[0]?.path[0] ?? "");
      const rule = FIELD_RULES[field] ?? "형식이 맞지 않습니다";
      return {
        ok: false,
        reason: `findings 블록의 index ${index} 항목이 형식에 맞지 않습니다: ${rule}.`,
      };
    }
    const file = item.data.file == null || item.data.file.trim() === "" ? null : item.data.file;
    findings.push({
      file,
      line: file === null ? null : (item.data.line ?? null),
      severity: item.data.severity,
      content: item.data.content,
    });
  }
  return { ok: true, findings };
}

function lastFindingsBlock(text: string): { body: string; closed: boolean } | null {
  const lines = text.split(/\r?\n/);
  let last: { body: string; closed: boolean } | null = null;
  let i = 0;
  while (i < lines.length) {
    if (!OPEN_LINE.test(lines[i] ?? "")) {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (
      end < lines.length &&
      !CLOSE_LINE.test(lines[end] ?? "") &&
      !OPEN_LINE.test(lines[end] ?? "")
    ) {
      end += 1;
    }
    // 닫히기 전에 새 여는 줄이 나오면 앞 블록은 버리고 새 블록부터 다시 읽는다. 닫히지 않은 인용 뒤의 진짜 블록을 놓치지 않기 위해서다.
    if (end < lines.length && OPEN_LINE.test(lines[end] ?? "")) {
      i = end;
      continue;
    }
    last = { body: lines.slice(i + 1, end).join("\n"), closed: end < lines.length };
    i = end + 1;
  }
  return last;
}

function normalizeSteps(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .toLowerCase();
}

/** 같은 파일을 같은 문자열로 만든다. 절대 경로와 상대 경로로 적은 일꾼을 같은 파일로 보려고 cwd를 뗀다. */
export function normalizePath(file: string, cwd: string | null): string {
  let path = normalizeSteps(file);
  if (cwd !== null) {
    const base = normalizeSteps(cwd).replace(/\/+$/, "");
    if (path.startsWith(`${base}/`)) path = path.slice(base.length + 1);
  }
  return path.replace(/\/+$/, "");
}

/** 정규화하면 빈 문자열이 되는 경로("./", 작업 폴더 자체 등)는 위치 없는 지적으로 다룬다. */
function locationOf(file: string | null, cwd: string | null): string | null {
  if (file === null) return null;
  const path = normalizePath(file, cwd);
  return path === "" ? null : path;
}

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

interface Entry {
  seq: number;
  file: string | null;
  item: GroupItem;
}

/** null을 뒤로 보내는 오름차순 비교 */
function compareNullable<T extends string | number>(a: T | null, b: T | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

export function groupFindings(
  reports: WorkerReport[],
  options: { lineWindow?: number } = {},
): FindingGroup[] {
  const lineWindow = options.lineWindow ?? DEFAULT_LINE_WINDOW;

  const entries: Entry[] = [];
  for (const report of reports) {
    for (const finding of report.findings) {
      entries.push({
        seq: entries.length,
        file: locationOf(finding.file, report.cwd),
        item: {
          jobId: report.jobId,
          file: finding.file,
          line: finding.line,
          severity: finding.severity,
          content: finding.content,
        },
      });
    }
  }

  const buckets: Entry[][] = [];
  const linedByFile = new Map<string, Entry[]>();
  const unlinedByFile = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.file === null) {
      buckets.push([entry]);
      continue;
    }
    const target = entry.item.line === null ? unlinedByFile : linedByFile;
    const list = target.get(entry.file);
    if (list) list.push(entry);
    else target.set(entry.file, [entry]);
  }
  buckets.push(...unlinedByFile.values());
  for (const list of linedByFile.values()) {
    list.sort((a, b) => (a.item.line ?? 0) - (b.item.line ?? 0) || a.seq - b.seq);
    let current: Entry[] = [];
    let baseLine = 0;
    for (const entry of list) {
      const line = entry.item.line ?? 0;
      // 기준은 묶음의 첫 줄에 고정한다. 직전 줄과 비교하면 가까운 지적이 이어질 때 묶음이 끝없이 늘어난다.
      if (current.length === 0 || line - baseLine > lineWindow) {
        current = [];
        baseLine = line;
        buckets.push(current);
      }
      current.push(entry);
    }
  }

  const groups = buckets.map((bucket) => {
    const sorted = [...bucket].sort(
      (a, b) => compareNullable(a.item.line, b.item.line) || a.seq - b.seq,
    );
    const hasLocation = sorted[0]?.file != null;
    const lines = hasLocation
      ? sorted.map((e) => e.item.line).filter((l): l is number => l !== null)
      : [];
    const group: FindingGroup = {
      file: sorted[0]?.file ?? null,
      lineFrom: lines.length > 0 ? Math.min(...lines) : null,
      lineTo: lines.length > 0 ? Math.max(...lines) : null,
      reporters: new Set(sorted.map((e) => e.item.jobId)).size,
      severity: sorted.reduce<Severity>(
        (top, e) => (SEVERITY_RANK[e.item.severity] < SEVERITY_RANK[top] ? e.item.severity : top),
        "low",
      ),
      items: sorted.map((e) => e.item),
    };
    return { group, first: Math.min(...bucket.map((e) => e.seq)) };
  });

  groups.sort(
    (a, b) =>
      b.group.reporters - a.group.reporters ||
      SEVERITY_RANK[a.group.severity] - SEVERITY_RANK[b.group.severity] ||
      compareNullable(a.group.file, b.group.file) ||
      compareNullable(a.group.lineFrom, b.group.lineFrom) ||
      a.first - b.first,
  );
  return groups.map((g) => g.group);
}
