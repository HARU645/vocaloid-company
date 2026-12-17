// 일꾼 CLI 배포 파일 받기와 풀기. 배포 목록을 읽는 것은 드라이버 폴더의 release.ts가 맡는다.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { promisify } from "node:util";

export const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

export interface Digest {
  algorithm: "sha256" | "sha512";
  /** 16진수. 대소문자는 가리지 않는다 */
  hex: string;
}

/** 배포 목록 같은 작은 JSON을 읽는다. HTTP 오류는 던진다. */
export async function fetchJson(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`배포 목록을 읽지 못했습니다(HTTP ${response.status})`);
  return response.json();
}

/** 해시가 맞을 때만 file이 남는다. 받다가 끊기거나 해시가 다르면 file을 지우고 던진다. */
export async function downloadVerified(
  url: string,
  digest: Digest,
  file: string,
  label: string,
  fetcher: typeof fetch,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      throw new Error(`${label}을 받지 못했습니다(HTTP ${response.status})`);
    }
    const hash = createHash(digest.algorithm);
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), tap, createWriteStream(file));
    if (hash.digest("hex") !== digest.hex.toLowerCase()) {
      throw new Error(
        `받은 ${label}의 ${digest.algorithm === "sha256" ? "SHA-256" : "SHA-512"}이 배포 목록과 다릅니다`,
      );
    }
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
}

/** 받은 묶음을 임시 폴더에 풀고, pick이 고른 폴더를 버전 폴더로 옮긴다. 실패하면 아무것도 남기지 않는다. */
export async function installArchive(options: {
  url: string;
  digest: Digest;
  label: string;
  /** clis\<CLI> */
  cliDir: string;
  /** 버전 폴더 */
  target: string;
  fetcher: typeof fetch;
  /** 푼 폴더 안에서 버전 폴더가 될 폴더를 고른다. 맞지 않으면 던진다 */
  pick: (extracted: string) => Promise<string>;
}): Promise<void> {
  const id = randomUUID();
  const archive = join(options.cliDir, `download-${id}.tgz`);
  const staged = join(options.cliDir, `staged-${id}`);
  try {
    await downloadVerified(options.url, options.digest, archive, options.label, options.fetcher);
    await extractTarGz(archive, staged);
    const folder = await options.pick(staged);
    await rename(folder, options.target);
  } finally {
    await rm(archive, { force: true });
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * .tar.gz를 dir에 푼다. Windows에서는 System32의 tar(bsdtar)를 쓴다.
 * PATH의 다른 tar(Git의 GNU tar)는 C:를 원격 호스트로 읽는다.
 */
export async function extractTarGz(archive: string, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  await promisify(execFile)(tar, ["-xzf", archive, "-C", dir], {
    timeout: 10 * 60_000,
    windowsHide: true,
  });
}

/** --version 출력에서 처음 나오는 버전. install-cli.mjs와 같은 규칙이다. 실행되지 않으면 던진다. */
export async function reportedVersion(
  exe: string,
  env: Record<string, string> = {},
): Promise<string> {
  const { stdout } = await promisify(execFile)(exe, ["--version"], {
    env: { ...process.env, ...env },
    timeout: 60_000,
    windowsHide: true,
  });
  return /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0] ?? stdout.trim();
}
