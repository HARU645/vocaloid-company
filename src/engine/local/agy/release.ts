// agy의 배포 목록과 내려받기. 공식 설치 스크립트(antigravity.google/cli/install.ps1)와 같은 주소와 검사를 쓴다.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import * as z from "zod";
import { type AgyVersions, isVersion } from "./versions.js";

const MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

const manifestSchema = z.object({
  version: z.string().refine(isVersion, "버전 형식이 아닙니다"),
  url: z.url({ protocol: /^https$/ }),
  sha512: z.string().regex(/^[0-9a-f]{128}$/i),
});
export type AgyRelease = z.infer<typeof manifestSchema>;

export async function fetchRelease(fetcher: typeof fetch = fetch): Promise<AgyRelease> {
  const url = `${MANIFEST_BASE}/windows_${process.arch === "arm64" ? "arm64" : "amd64"}.json`;
  const response = await fetcher(url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`배포 목록을 읽지 못했습니다(HTTP ${response.status})`);
  const parsed = manifestSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error(`배포 목록의 형식이 바뀌었습니다: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** 해시가 맞을 때만 버전 폴더에 넣는다. 받다가 끊긴 파일은 버전 폴더에 들어가지 않는다. */
export async function downloadRelease(
  release: AgyRelease,
  versions: AgyVersions,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await mkdir(versions.dir, { recursive: true });
  const staged = join(versions.dir, `download-${randomUUID()}.tmp`);
  try {
    const response = await fetcher(release.url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok || !response.body) {
      throw new Error(`agy ${release.version}을 받지 못했습니다(HTTP ${response.status})`);
    }
    const hash = createHash("sha512");
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const body = Readable.fromWeb(response.body as ReadableStream);
    await pipeline(body, tap, createWriteStream(staged));
    if (hash.digest("hex") !== release.sha512.toLowerCase()) {
      throw new Error(`받은 agy ${release.version}의 SHA-512가 배포 목록과 다릅니다`);
    }
    const target = versions.exePath(release.version);
    await mkdir(dirname(target), { recursive: true });
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
}
