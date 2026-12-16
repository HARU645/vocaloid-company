// 변경 보기. 목록과 diff를 한 번에 주고, 길면 파일별로 나눠 준다.
import { ToolError } from "../mcp/tool-result.js";
import { isAutorunPath } from "./autorun.js";
import {
  type ChangedFile,
  diffFile,
  fingerprint,
  isCommittable,
  listChangedFiles,
} from "./changed-files.js";
import type { Repository } from "./repository.js";
import type { Snapshot, SnapshotFile, SnapshotStore } from "./snapshots.js";

/** 응답 하나에 담는 diff의 글자 수. 앱은 긴 도구 응답을 자른다. */
export const MAX_DIFF_CHARS = 30_000;
/** 한 번에 보여 주는 파일 수. 보여 주지 않은 파일은 snapshot에도 없어서 커밋할 수 없다. */
export const MAX_FILES = 300;
/** 파일마다 git을 한 번씩 부르므로 응답이 늦어지지 않게 끊는다. */
const MAX_INLINE_DIFFS = 60;

export type DiffOmitted = "binary" | "too_large" | "read_separately";

export interface ReviewedFile extends ChangedFile {
  committable: boolean;
  /** 나중에 저절로 실행될 수 있는 파일 */
  autorun: boolean;
  diff: string | null;
  diffOmitted: DiffOmitted | null;
}

export interface Review {
  snapshot: string;
  files: ReviewedFile[];
  totalFiles: number;
}

export async function reviewChanges(repo: Repository, store: SnapshotStore): Promise<Review> {
  const all = await listChangedFiles(repo);
  const listed = all.slice(0, MAX_FILES);
  // diff보다 먼저 찍는다. 그 사이 바뀐 파일은 커밋할 때 "바뀌었다"로 걸린다.
  const files: SnapshotFile[] = [];
  for (const file of listed) {
    files.push({ ...file, fingerprint: await fingerprint(repo.root, file.path) });
  }
  const { root, head, branch } = repo;
  const snapshot = await store.save({ root, head, branch, files });

  let left = MAX_DIFF_CHARS;
  const reviewed: ReviewedFile[] = [];
  for (const [index, file] of listed.entries()) {
    let diff: string | null = null;
    let diffOmitted: DiffOmitted | null = null;
    if (isCommittable(file) || file.kind === "linked_folder") {
      diffOmitted = "read_separately";
      if (index < MAX_INLINE_DIFFS && left > 0) {
        const result = await diffFile(repo, file);
        if (!result.ok) diffOmitted = result.reason;
        else if (result.text.length <= left) {
          diff = result.text;
          diffOmitted = null;
          left -= diff.length;
        }
      }
    }
    const committable = isCommittable(file);
    reviewed.push({ ...file, committable, autorun: isAutorunPath(file.path), diff, diffOmitted });
  }
  return { snapshot, files: reviewed, totalFiles: all.length };
}

export interface DiffPage {
  path: string;
  diff: string | null;
  diffOmitted: DiffOmitted | null;
  nextOffset: number | null;
}

/** 파일 하나의 diff를 이어 읽는다. 처음 본 상태와 다르면 거절해서, 섞인 내용을 보고 커밋하는 일을 막는다. */
export async function readDiffPage(
  repo: Repository,
  snapshot: Snapshot,
  path: string,
  offset: number,
): Promise<DiffPage> {
  const [file] = await selectUnchanged(repo, snapshot, [path]);
  if (file === undefined) throw new Error(`파일을 고르지 못했습니다: ${path}`);
  const result = await diffFile(repo, file);
  if (!result.ok) {
    return { path: file.path, diff: null, diffOmitted: result.reason, nextOffset: null };
  }
  const end = offset + MAX_DIFF_CHARS;
  return {
    path: file.path,
    diff: result.text.slice(offset, end),
    diffOmitted: null,
    nextOffset: end < result.text.length ? end : null,
  };
}

/** 고른 파일을 snapshot에서 찾고, 그 뒤 HEAD나 그 파일이 바뀌지 않았는지 확인한다. */
export async function selectUnchanged(
  repo: Repository,
  snapshot: Snapshot,
  paths: readonly string[],
): Promise<SnapshotFile[]> {
  if (snapshot.root !== repo.root) {
    throw new ToolError(
      "invalid_input",
      `snapshot은 "${snapshot.root}"의 것인데 "${repo.root}"에 쓰려고 했습니다. 같은 폴더로 changes를 다시 부르세요.`,
    );
  }
  const wanted = [...new Set(paths.map((path) => path.replaceAll("\\", "/").replace(/^\.\//, "")))];
  const byPath = new Map(snapshot.files.map((file) => [file.path, file]));
  const selected = wanted.flatMap((path) => byPath.get(path) ?? []);
  const unknown = wanted.filter((path) => !byPath.has(path));
  if (unknown.length > 0) {
    throw new ToolError(
      "invalid_input",
      `changes 목록에 없는 파일입니다: ${unknown.slice(0, 5).join(", ")}. changes가 돌려준 path를 그대로 넣으세요.`,
    );
  }
  if (repo.head !== snapshot.head || repo.branch !== snapshot.branch) {
    throw new ToolError(
      "snapshot_changed",
      "changes를 본 뒤 저장소의 커밋이나 브랜치가 바뀌었습니다. changes를 다시 불러 확인하세요.",
    );
  }
  const changed: string[] = [];
  for (const file of selected) {
    if ((await fingerprint(repo.root, file.path)) !== file.fingerprint) changed.push(file.path);
  }
  if (changed.length > 0) {
    throw new ToolError(
      "snapshot_changed",
      `changes를 본 뒤 내용이 바뀐 파일이 있습니다: ${changed.slice(0, 5).join(", ")}. changes를 다시 불러 확인하세요.`,
    );
  }
  return selected;
}
