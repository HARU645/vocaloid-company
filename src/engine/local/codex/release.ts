// Codex의 배포 목록과 내려받기. 공식 설치 스크립트(scripts/install/install.ps1)의 GitHub 경로와 같은 목록과 검사를 쓴다.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import { fetchJson, installArchive, reportedVersion } from "../cli-download.js";
import { type CliVersions, isVersion } from "../cli-versions.js";

const LATEST = "https://api.github.com/repos/openai/codex/releases/latest";
/** install-cli.mjs와 같은 목록. exe만으로는 샌드박스가 돌지 않는다 */
export const CODEX_REQUIRED = [
  "codex-package.json",
  join("bin", "codex.exe"),
  join("codex-resources", "codex-windows-sandbox-setup.exe"),
  join("codex-resources", "codex-command-runner.exe"),
];

const releaseSchema = z.object({
  tag_name: z.string(),
  assets: z.array(
    z.object({ name: z.string(), digest: z.string().nullish(), browser_download_url: z.string() }),
  ),
});

export interface CodexRelease {
  version: string;
  url: string;
  sha256: string;
}

export function assetName(arch = process.arch): string {
  return `codex-package-${arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc.tar.gz`;
}

export async function fetchCodexRelease(fetcher: typeof fetch = fetch): Promise<CodexRelease> {
  const parsed = releaseSchema.safeParse(await fetchJson(LATEST, fetcher));
  if (!parsed.success) {
    throw new Error(`Codex 배포 목록의 형식이 바뀌었습니다: ${z.prettifyError(parsed.error)}`);
  }
  const version = parsed.data.tag_name.replace(/^(rust-v|v)/, "");
  if (!isVersion(version)) throw new Error(`Codex 배포 목록의 버전 형식이 아닙니다: ${version}`);
  const name = assetName();
  const asset = parsed.data.assets.find((entry) => entry.name === name);
  if (!asset) throw new Error(`Codex ${version} 배포 목록에 ${name}이 없습니다`);
  const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? "")?.[1];
  if (!sha256) throw new Error(`Codex ${version} 배포 목록에 ${name}의 SHA-256이 없습니다`);
  if (!z.url({ protocol: /^https$/ }).safeParse(asset.browser_download_url).success) {
    throw new Error(`Codex ${version} 배포 파일의 주소가 https가 아닙니다`);
  }
  return { version, url: asset.browser_download_url, sha256 };
}

export async function installCodexRelease(
  release: CodexRelease,
  versions: CliVersions,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await installArchive({
    url: release.url,
    digest: { algorithm: "sha256", hex: release.sha256 },
    label: `Codex ${release.version}`,
    cliDir: versions.dir,
    target: join(versions.dir, release.version),
    fetcher,
    pick: async (extracted) => {
      const folder = await packageFolder(extracted);
      const reported = await reportedVersion(join(folder, "bin", "codex.exe"));
      if (reported !== release.version) {
        throw new Error(
          `받은 Codex가 밝힌 버전(${reported})이 배포 목록(${release.version})과 다릅니다`,
        );
      }
      return folder;
    },
  });
}

/** 묶음의 맨 위나 그 아래 폴더 하나에 배포 폴더가 있다. 필요한 파일이 모두 있어야 한다. */
async function packageFolder(extracted: string): Promise<string> {
  const candidates = [extracted];
  for (const entry of await readdir(extracted, { withFileTypes: true })) {
    if (entry.isDirectory()) candidates.push(join(extracted, entry.name));
  }
  for (const folder of candidates) {
    const present = await Promise.all(
      CODEX_REQUIRED.map(async (file) =>
        (await stat(join(folder, file)).catch(() => null))?.isFile(),
      ),
    );
    if (present.every(Boolean)) return folder;
  }
  throw new Error(`받은 Codex 묶음에 필요한 파일(${CODEX_REQUIRED.join(", ")})이 없습니다`);
}
