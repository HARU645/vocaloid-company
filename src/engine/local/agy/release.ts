// agy의 배포 목록과 내려받기. 공식 설치 스크립트(antigravity.google/cli/install.ps1)와 같은 주소와 검사를 쓴다.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as z from "zod";
import { downloadVerified, fetchJson } from "../cli-download.js";
import type { CliVersions } from "../cli-versions.js";
import { isVersion } from "./versions.js";

const MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const manifestSchema = z.object({
  version: z.string().refine(isVersion, "버전 형식이 아닙니다"),
  url: z.url({ protocol: /^https$/ }),
  sha512: z.string().regex(/^[0-9a-f]{128}$/i),
});
export type AgyRelease = z.infer<typeof manifestSchema>;

export async function fetchRelease(fetcher: typeof fetch = fetch): Promise<AgyRelease> {
  const url = `${MANIFEST_BASE}/windows_${process.arch === "arm64" ? "arm64" : "amd64"}.json`;
  const parsed = manifestSchema.safeParse(await fetchJson(url, fetcher));
  if (!parsed.success) {
    throw new Error(`배포 목록의 형식이 바뀌었습니다: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** 해시가 맞을 때만 버전 폴더에 넣는다. 받다가 끊긴 파일은 버전 폴더에 들어가지 않는다. */
export async function downloadRelease(
  release: AgyRelease,
  versions: CliVersions,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const staged = join(versions.dir, `download-${randomUUID()}.tmp`);
  try {
    await downloadVerified(
      release.url,
      { algorithm: "sha512", hex: release.sha512 },
      staged,
      `agy ${release.version}`,
      fetcher,
    );
    const target = versions.exePath(release.version);
    await mkdir(dirname(target), { recursive: true });
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
}
