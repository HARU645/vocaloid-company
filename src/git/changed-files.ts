// HEAD와 달라진 파일 목록과 파일 하나의 diff. 스테이징 여부는 구분하지 않는다.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { Repository } from "./repository.js";

export type ChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "type_changed"
  | "conflicted"
  /** 하위 폴더에 있는 다른 저장소. 이 저장소에 담을 수 없다 */
  | "nested_repository"
  /** 다른 곳을 가리키는 폴더(정션). git은 Windows에서 그 안의 파일까지 이 저장소의 것으로 본다 */
  | "linked_folder"
  | "submodule";

export interface ChangedFile {
  /** 저장소 최상위 기준 경로. 구분자는 / */
  path: string;
  kind: ChangeKind;
  /** git이 아직 모르는 새 파일 */
  untracked: boolean;
  additions: number | null;
  deletions: number | null;
}

export type FileDiff = { ok: true; text: string } | { ok: false; reason: "binary" | "too_large" };

/** 커밋이 없는 저장소는 빈 트리와 비교한다. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_HASH_BYTES = 256 * 1024 * 1024;
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
const KINDS: Record<string, ChangeKind> = {
  A: "added",
  D: "deleted",
  T: "type_changed",
};

export function isCommittable(file: ChangedFile): boolean {
  return !["conflicted", "nested_repository", "linked_folder", "submodule"].includes(file.kind);
}

export async function listChangedFiles(repo: Repository): Promise<ChangedFile[]> {
  const base = repo.head ?? EMPTY_TREE;
  const [raw, numstat, unmerged, others] = await Promise.all([
    repo.must(["diff", "--raw", "-z", ...PLAIN_DIFF, base, "--", repo.scope]),
    repo.must(["diff", "--numstat", "-z", ...PLAIN_DIFF, base, "--", repo.scope]),
    repo.must(["ls-files", "--unmerged", "-z", "--", repo.scope]),
    repo.must(["ls-files", "--others", "--exclude-standard", "-z", "--", repo.scope]),
  ]);
  const files = new Map<string, ChangedFile>();
  const counts = new Map<string, [number | null, number | null]>();
  for (const line of numstat.split("\0")) {
    const [added, deleted, ...path] = line.split("\t");
    if (path.length > 0) counts.set(path.join("\t"), [toCount(added), toCount(deleted)]);
  }
  const conflicted = new Set(unmerged.split("\0").map((line) => line.split("\t")[1]));
  const fields = raw.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1] ?? "";
    const [oldMode = "", newMode = "", , , status = ""] = (fields[i] ?? "").slice(1).split(" ");
    const submodule = oldMode === "160000" || newMode === "160000";
    const kind = conflicted.has(path)
      ? "conflicted"
      : submodule
        ? "submodule"
        : (KINDS[status[0] ?? ""] ?? "modified");
    const [additions, deletions] = counts.get(path) ?? [null, null];
    files.set(path, { path, kind, untracked: false, additions, deletions });
  }
  const linkedFolder = createLinkFinder(repo.root);
  for (const listed of others.split("\0")) {
    if (listed === "") continue;
    const link = await linkedFolder(listed);
    const path = link ?? listed;
    const nested = path.endsWith("/");
    files.set(path, {
      path,
      kind:
        link !== null
          ? "linked_folder"
          : nested
            ? "nested_repository"
            : files.has(path)
              ? "modified"
              : "added",
      untracked: true,
      additions: null,
      deletions: null,
    });
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** 경로 중간에 링크인 폴더가 있으면 그 폴더를 돌려준다. 따라 들어가면 저장소 밖의 내용을 보여 주게 된다. */
function createLinkFinder(root: string): (path: string) => Promise<string | null> {
  const known = new Map<string, boolean>();
  return async (path) => {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      let isLink = known.get(folder);
      if (isLink === undefined) {
        isLink = (await lstat(join(root, folder)).catch(() => null))?.isSymbolicLink() ?? false;
        known.set(folder, isLink);
      }
      if (isLink) return folder;
    }
    return null;
  };
}

function toCount(value: string | undefined): number | null {
  return value === undefined || value === "-" ? null : Number(value);
}

/** 파일의 지금 내용을 가리키는 값. 내용이 같으면 같다. */
export async function fingerprint(root: string, path: string): Promise<string> {
  const file = join(root, path);
  const info = await lstat(file).catch(() => null);
  if (info === null) return "missing";
  if (info.isSymbolicLink()) return `link:${await readlink(file)}`;
  if (!info.isFile()) return "not-a-file";
  // 아주 큰 파일은 읽는 데 오래 걸려 크기와 시각으로 본다.
  if (info.size > MAX_HASH_BYTES) return `stat:${info.size}:${info.mtimeMs}`;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest("hex")}`;
}

export async function diffFile(repo: Repository, file: ChangedFile): Promise<FileDiff> {
  if (file.untracked) return newFileDiff(repo.root, file.path);
  const args = ["diff", ...PLAIN_DIFF, repo.head ?? EMPTY_TREE, "--", file.path];
  const result = await repo.git(args, { maxBytes: MAX_DIFF_BYTES });
  if (result.truncated) return { ok: false, reason: "too_large" };
  if (result.code !== 0) return { ok: true, text: await repo.must(args) };
  if (/^Binary files .* differ$/m.test(result.stdout)) return { ok: false, reason: "binary" };
  return { ok: true, text: result.stdout };
}

async function newFileDiff(root: string, path: string): Promise<FileDiff> {
  const file = join(root, path);
  const info = await lstat(file);
  // 링크를 따라가면 저장소 밖의 내용을 보여 주게 된다.
  const link = info.isSymbolicLink();
  if (!link && info.size > MAX_DIFF_BYTES) return { ok: false, reason: "too_large" };
  const content = link ? Buffer.from(await readlink(file)) : await readFile(file);
  if (content.subarray(0, 8000).includes(0)) return { ok: false, reason: "binary" };
  const text = content.toString("utf8");
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const head = `--- /dev/null\n+++ b/${path}\n`;
  if (lines.length === 0) return { ok: true, text: head };
  const tail = text.endsWith("\n") ? "" : "\\ No newline at end of file\n";
  const body = lines.map((line) => `+${line}\n`).join("");
  return { ok: true, text: `${head}@@ -0,0 +1,${lines.length} @@\n${body}${tail}` };
}
