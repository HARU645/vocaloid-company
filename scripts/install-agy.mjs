// 이미 설치된 agy를 린 전용 폴더에 복사하고 지금 쓸 버전으로 정한다. 하루가 평소 쓰는 agy는 건드리지 않는다.
//   npm run install:agy             %LOCALAPPDATA%\agy\bin\agy.exe에서 복사
//   npm run install:agy -- <경로>   다른 agy.exe에서 복사
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const home = resolve(process.env.VOCALOID_HOME?.trim() || join(homedir(), ".vocaloid-company"));
const source = process.argv[2] ?? join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");
if (!existsSync(source)) {
  console.error(
    `agy를 찾지 못했습니다: ${source}. Antigravity CLI를 설치하고 로그인한 뒤 다시 실행하세요.`,
  );
  process.exit(1);
}

const clis = join(home, "clis", "agy");
mkdirSync(clis, { recursive: true });
// 복사하는 사이 원본이 업데이트될 수 있으므로 복사본의 버전을 본다.
const staged = join(clis, `staged-${process.pid}.exe`);
try {
  copyFileSync(source, staged);
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  const version = execFileSync(staged, ["--version"], { encoding: "utf8", env }).trim();
  if (!/^[0-9][\w.-]*$/.test(version)) throw new Error(`버전을 읽지 못했습니다: ${version}`);
  const target = join(clis, version, "agy.exe");
  if (existsSync(target)) {
    console.log(`이미 있습니다: ${target}`);
  } else {
    mkdirSync(join(clis, version), { recursive: true });
    renameSync(staged, target);
    console.log(`넣었습니다: ${target}`);
  }
  const current = join(clis, "current.json");
  writeFileSync(`${current}.tmp`, `${JSON.stringify({ version }, null, 2)}\n`);
  renameSync(`${current}.tmp`, current);
  console.log(`린이 쓸 버전: ${version}`);
} finally {
  rmSync(staged, { force: true });
}
