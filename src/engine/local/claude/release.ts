// Claude 일꾼의 배포 목록과 내려받기. Agent SDK의 플랫폼 패키지에 든 claude.exe를 npm에서 받는다(M9와 같은 출처).
import { join } from "node:path";
import * as z from "zod";
import { fetchJson, installArchive, reportedVersion } from "../cli-download.js";
import { type CliVersions, isVersion } from "../cli-versions.js";
import { CLAUDE_CLI, supported } from "./driver.js";

const REGISTRY = "https://registry.npmjs.org";
const SDK = "@anthropic-ai/claude-agent-sdk";

const sdkSchema = z.object({
  claudeCodeVersion: z.string().refine(isVersion, "버전 형식이 아닙니다"),
  optionalDependencies: z.record(z.string(), z.string()),
});
const platformSchema = z.object({
  dist: z.object({
    tarball: z.url({ protocol: /^https$/ }),
    integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
  }),
});

export interface ClaudeRelease {
  /** claude.exe가 밝히는 버전. 버전 폴더 이름이 된다 */
  version: string;
  url: string;
  sha512: string;
}

export function platformPackage(arch = process.arch): string {
  return `${SDK}-win32-${arch === "arm64" ? "arm64" : "x64"}`;
}

export async function fetchClaudeRelease(fetcher: typeof fetch = fetch): Promise<ClaudeRelease> {
  const sdk = sdkSchema.safeParse(await fetchJson(`${REGISTRY}/${SDK}/latest`, fetcher));
  if (!sdk.success) {
    throw new Error(`Claude 배포 목록의 형식이 바뀌었습니다: ${z.prettifyError(sdk.error)}`);
  }
  const version = sdk.data.claudeCodeVersion;
  if (!supported(version)) {
    throw new Error(`Claude 배포 목록의 버전(${version})이 드라이버가 받는 최소 버전보다 낮습니다`);
  }
  const name = platformPackage();
  const packageVersion = sdk.data.optionalDependencies[name];
  if (!packageVersion || !isVersion(packageVersion)) {
    throw new Error(`Claude 배포 목록에 ${name}의 버전이 없습니다`);
  }
  const platform = platformSchema.safeParse(
    await fetchJson(`${REGISTRY}/${name}/${packageVersion}`, fetcher),
  );
  if (!platform.success) {
    throw new Error(`${name} 배포 목록의 형식이 바뀌었습니다: ${z.prettifyError(platform.error)}`);
  }
  const { tarball, integrity } = platform.data.dist;
  const sha512 = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  return { version, url: tarball, sha512 };
}

export async function installClaudeRelease(
  release: ClaudeRelease,
  versions: CliVersions,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await installArchive({
    url: release.url,
    digest: { algorithm: "sha512", hex: release.sha512 },
    label: `Claude ${release.version}`,
    cliDir: versions.dir,
    target: join(versions.dir, release.version),
    fetcher,
    // npm 묶음은 package 폴더 아래에 claude.exe와 package.json, 사용권 문서가 있다. 그 폴더를 버전 폴더로 쓴다.
    pick: async (extracted) => {
      const folder = join(extracted, "package");
      const reported = await reportedVersion(join(folder, CLAUDE_CLI.exe), {
        DISABLE_AUTOUPDATER: "1",
      });
      if (reported !== release.version) {
        throw new Error(
          `받은 Claude가 밝힌 버전(${reported})이 배포 목록(${release.version})과 다릅니다`,
        );
      }
      return folder;
    },
  });
}
