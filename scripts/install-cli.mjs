// 이미 있는 CLI를 일꾼 전용 폴더에 복사하고 지금 쓸 버전으로 정한다. 하루가 평소 쓰는 설치는 건드리지 않는다.
//   node scripts/install-cli.mjs <agy|codex|claude> [원본 경로]
// CLI마다 다른 것은 원본의 기본 위치, 복사할 범위, 버전 폴더 안의 실행 파일 경로뿐이다(docs/m9-spec.md 8절).
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const localAppData = process.env.LOCALAPPDATA ?? "";
const repo = dirname(dirname(fileURLToPath(import.meta.url)));

// exe는 src/engine/local의 CliSpec과 같아야 한다. 빌드 없이 돌아야 해서 가져다 쓰지 않는다.
const CLIS = {
  agy: {
    exe: "agy.exe",
    source: () => join(localAppData, "agy", "bin", "agy.exe"),
    missing: "Antigravity CLI를 설치하고 로그인한 뒤 다시 실행하세요.",
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  },
  codex: {
    exe: join("bin", "codex.exe"),
    // bin은 지금 배포 폴더를 가리키는 링크다. 링크를 푼 뒤에야 상위가 배포 폴더가 된다.
    source: () => {
      const bin = join(localAppData, "Programs", "OpenAI", "Codex", "bin");
      return existsSync(bin) ? dirname(realpathSync(bin)) : bin;
    },
    missing: "Codex CLI를 설치한 뒤 다시 실행하거나 배포 폴더의 경로를 주세요.",
    // exe만으로는 샌드박스가 돌지 않으므로 배포 폴더를 통째로 복사한다.
    folder: true,
    required: [
      "codex-package.json",
      join("bin", "codex.exe"),
      join("codex-resources", "codex-windows-sandbox-setup.exe"),
      join("codex-resources", "codex-command-runner.exe"),
    ],
  },
  claude: {
    exe: "claude.exe",
    // 하루가 설치한 claude는 스스로 업데이트되므로 SDK와 함께 시험된 것을 쓴다.
    source: () =>
      join(repo, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64", "claude.exe"),
    missing: "저장소에서 npm install을 실행한 뒤 다시 실행하세요.",
    env: { DISABLE_AUTOUPDATER: "1" },
  },
};

class InstallError extends Error {}

/** 방금 실행한 파일은 백신 검사 때문에 잠깐 잠겨 있을 수 있다. */
function renameWhenFree(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

function remove(path) {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

/**
 * 옛 폴더를 지우기 전에 옆으로 옮긴다. 도는 작업이 잡고 있으면 옮기기에서 실패해 옛 폴더가 온전히 남고,
 * 지우다 만 버전 폴더가 생기지 않는다.
 */
function replace(staged, target) {
  const old = `${staged}-old`;
  remove(old);
  if (existsSync(target)) renameWhenFree(target, old);
  try {
    renameWhenFree(staged, target);
  } catch (error) {
    if (existsSync(old)) renameWhenFree(old, target);
    throw error;
  }
  try {
    remove(old);
  } catch {
    console.log(`옛 폴더를 지우지 못했습니다: ${old}. 일이 끝난 뒤 지우세요.`);
  }
}

/** 같은 버전을 다시 설치해도 차단 표시와 되돌릴 버전이 사라지면 안 된다. */
function kept(current, version) {
  if (!existsSync(current)) return {};
  const text = readFileSync(current, "utf8");
  try {
    const before = JSON.parse(text);
    if (before?.version !== version) return {};
    return { previous: before.previous, blocked: before.blocked };
  } catch {
    // 깨진 파일에는 남길 것이 없고, 새로 쓰면 고쳐진다.
    return {};
  }
}

function install(name, given) {
  const cli = CLIS[name];
  const home = resolve(process.env.VOCALOID_HOME?.trim() || join(homedir(), ".vocaloid-company"));
  let source = resolve(given ?? cli.source());
  if (!existsSync(source)) {
    throw new InstallError(`${name}를 찾지 못했습니다: ${source}. ${cli.missing}`);
  }
  source = realpathSync(source);
  const absent = (cli.required ?? []).filter((file) => !existsSync(join(source, file)));
  if (absent.length > 0) {
    throw new InstallError(
      `${name} 배포 폴더에 필요한 파일이 없습니다: ${source}(${absent.join(", ")}). ${name}를 다시 설치하거나 배포 폴더의 경로를 주세요.`,
    );
  }

  const dir = join(home, "clis", name);
  // 복사하는 사이 원본이 업데이트될 수 있으므로 복사본의 버전을 본다.
  const staged = join(dir, `staged-${process.pid}`);
  remove(staged);
  mkdirSync(staged, { recursive: true });
  try {
    console.log(`복사합니다: ${source}`);
    if (cli.folder) cpSync(source, staged, { recursive: true });
    else copyFileSync(source, join(staged, cli.exe));

    const output = execFileSync(join(staged, cli.exe), ["--version"], {
      encoding: "utf8",
      env: { ...process.env, ...cli.env },
      timeout: 60_000,
      windowsHide: true,
    });
    const version = /\d+\.\d+\.\d+[\w.-]*/.exec(output)?.[0];
    if (!version) {
      throw new InstallError(
        `${name}의 버전을 읽지 못했습니다: ${output.trim()}. 원본이 ${name}가 맞는지 확인하고 다시 실행하세요.`,
      );
    }

    const target = join(dir, version);
    const exe = join(target, cli.exe);
    const needed = [cli.exe, ...(cli.required ?? [])];
    if (needed.every((file) => existsSync(join(target, file)))) {
      console.log(`이미 있습니다: ${exe}`);
    } else {
      replace(staged, target);
      console.log(`넣었습니다: ${exe}`);
    }

    const current = join(dir, "current.json");
    const next = { version, ...kept(current, version) };
    writeFileSync(`${current}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    renameWhenFree(`${current}.tmp`, current);
    console.log(`${name} 일꾼이 쓸 버전: ${version}`);
    if (next.blocked !== undefined) {
      console.log(
        `이 버전은 차단된 채입니다(${next.blocked}). npm run update:${name}로 격리를 다시 시험하세요.`,
      );
    }
  } finally {
    remove(staged);
  }
}

const [name, source] = process.argv.slice(2);
if (!Object.hasOwn(CLIS, name ?? "")) {
  console.error(
    `설치할 CLI를 알 수 없습니다: ${name ?? "(없음)"}. ${Object.keys(CLIS).join(", ")} 중 하나를 주고 다시 실행하세요.`,
  );
  process.exit(1);
}
try {
  install(name, source);
} catch (error) {
  console.error(
    error instanceof InstallError
      ? error.message
      : `${name}를 설치하지 못했습니다(${error.message}). 원본과 대상 폴더를 확인하고 다시 실행하세요.`,
  );
  process.exitCode = 1;
}
