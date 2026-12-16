# 자체 엔진 1단계 설계: 공통 뼈대와 린

2026-12-16 작성. 목표와 승인 기준은 `docs/engine-intent.md`에 있다. 이 문서는 M6, M7, M8의 구현 기준이다. 구현자와 테스트 작성자는 서로 다른 에이전트로 두고, 테스트 작성자는 이 문서만 보고 쓴다.

## 1. 한눈에 보기

```
Claude·ChatGPT 앱 ─ MCP 서버(stdio, HTTP)
                      └ RouterEngine
                          ├ PaseoEngine   codex, claude (지금 그대로)
                          └ LocalEngine   gemini
                              └ 작업 폴더(파일) ← 작업마다 실행기 1개 → agy
```

- 작업 하나에 실행기(runner) 프로세스 하나를 띄운다. 실행기가 CLI를 실행하고 상태를 파일로 남긴다.
- MCP 서버는 파일을 읽고 쓰기만 한다. 그래서 stdio 서버와 HTTP 서버가 같은 작업을 보고, 서버를 다시 시작해도 작업이 이어진다.
- 상주 프로그램, IPC, DB를 새로 만들지 않는다. 일이 없으면 떠 있는 프로세스도 없다.

## 2. 마일스톤

| 단계 | 내용 | 완료 기준 |
| --- | --- | --- |
| M6 | 라우터, 작업 저장소, 실행기, 린 | 앱에서 린과 Codex, Claude를 동시에 맡기고 결과를 받는다. 중단, 이어 시키기, 서버 재시작 뒤 조회가 된다. Paseo를 꺼도 린은 된다. |
| M7 | 승인, 변경 보기, 커밋 | 폰 채팅만으로 린에게 맡기고, 막힌 폴더를 열어 주고, 변경을 보고, 커밋과 push까지 한다. |
| M8 | CLI 자동 업데이트 | 새 버전이 시험을 통과하면 교체되고, 일부러 깨뜨린 버전은 교체되지 않고 알림이 나온다. |
| 이후 | Codex, Claude, Paseo 제거 | 이 문서의 드라이버 인터페이스에 하나씩 옮긴다. 각각 실측 후 따로 설계한다. |

## 3. 파일 배치

| 파일 | 내용 |
| --- | --- |
| `src/engine/router.ts` | 공급자와 작업 ID로 엔진을 고른다 |
| `src/engine/local/local-engine.ts` | `Engine` 구현. 작업 폴더를 만들고 실행기를 띄우고 상태를 읽는다 |
| `src/engine/local/job-store.ts` | 작업 폴더 읽기·쓰기 |
| `src/engine/local/runner.ts` | 실행기. 턴을 돌리고 대기열을 처리한다. 프로세스 진입점은 `runner-main.ts` |
| `src/engine/local/lock.ts` | 작업당 실행기 하나를 지키는 잠금 |
| `src/engine/local/driver.ts` | CLI 드라이버 인터페이스 |
| `src/engine/local/agy/` | 린 드라이버: 설정 만들기, 출력 해석, 훅 |
| `src/engine/from-env.ts` | 두 진입점이 함께 쓰는 엔진 조립 |

CLI마다 다른 내용은 드라이버 폴더 하나에만 둔다. 업데이트로 깨졌을 때 고칠 곳을 한 군데로 줄인다.

## 4. 작업 폴더

`%USERPROFILE%\.vocaloid-company\jobs\<작업 ID>\`. 작업 ID는 `vc-<UUID>`다. `vc-`로 시작하지 않는 ID는 Paseo 작업이다.

| 파일 | 쓰는 쪽 | 내용 |
| --- | --- | --- |
| `job.json` | 서버, 한 번 | 공급자, 모델, 사고 수준, cwd, 지시문, 역할 지시문, 제목, CLI 버전 |
| `state.json` | 실행기 | 상태, 대화 ID, 마지막 답변, 오류, 진행 상황, 거절 목록, 열린 권한, 처리 중인 턴과 그 턴이 가져간 지시 이름, 갱신 시각 |
| `inbox\<시각>-<순번>-<UUID>-<종류>.json` | 서버 | 종류는 `prompt`(지시, 열어 줄 권한도 함께 담음), `cancel`(중단) |
| `done\` | 실행기 | 처리가 끝난 `inbox` 파일 |
| `events.jsonl` | 실행기 | CLI 출력 원문. 문제를 볼 때만 쓴다 |

- 파일은 임시 이름으로 쓰고 이름을 바꿔 넣는다. Windows에서 읽는 중인 파일과 겹쳐 실패하면 짧게 다시 시도한다.
- `inbox` 이름에 UUID가 있어 두 서버가 동시에 넣어도 겹치지 않는다. 처리 순서는 이름순이다. 첫 지시도 `inbox`로 넣는다.
- 끝난 지 30일이 지난 작업 폴더는 다음 작업을 시작할 때 지운다. 잠금을 잡고 폴더 이름을 바꾼 뒤, 그 사이 들어온 지시가 없을 때만 지운다.

### 잠금

실행기는 작업 ID로 만든 명명된 파이프(`\\.\pipe\vc-<UUID>`)를 열어 두는 것으로 잠금을 잡는다. 통신에는 쓰지 않는다. 두 번째로 열면 `EADDRINUSE`가 나고, 실행기가 죽으면 Windows가 바로 푼다(실측). PID를 비교하거나 남은 잠금 파일을 치울 필요가 없다. CI의 Ubuntu에서는 추상 소켓을 쓴다.

### 상태 읽기

서버는 아래 순서로 판정한다.

1. 새 지시가 있으면 `running`. 새 지시는 `inbox` 파일 중 `state.json`의 "가져간 지시"에 없는 것이다. 잠금이 비어 있으면 실행기를 띄운다.
2. `state.json`이 `running`인데 잠금이 비어 있으면 `failed`. "PC가 꺼졌거나 실행기가 멈췄습니다. 작업 폴더의 변경을 확인한 뒤 steer로 이어서 시키세요."
3. 그 밖에는 `state.json`의 상태.

실행기를 5초 간격으로 세 번 띄워도 잠금이 잡히지 않으면 `failed`로 알리고 다시 빌드하라고 안내한다. 지시는 `inbox`에 남고, 1분 뒤 상태를 읽으면 다시 띄운다.

## 5. 실행기

1. 잠금을 잡는다. 못 잡으면 바로 끝난다.
2. `inbox`를 읽어 보낼 지시와 열린 권한을 정하고, 가져간 파일 이름을 `state.json`에 적은 뒤 턴을 시작한다. 보낼 것이 없으면 5로 간다.
3. 드라이버로 턴 하나를 돌린다. 턴마다 CLI 프로세스를 새로 띄우고 대화 ID로 잇는다. 권한이 바뀌면 설정도 바뀌어야 하기 때문이다. 도는 동안 진행 상황(마지막 도구, 도구 호출 수, 마지막 움직임 시각)을 갱신하고 중단 요청을 본다.
4. 결과를 `state.json`에 쓰고 가져간 파일을 `done`으로 옮긴다. 2로 돌아간다.
5. 잠금을 푼다. 그다음 `inbox`를 한 번 더 본다. 새 지시가 있으면 1로 돌아간다.

- **지시 유실.** 서버는 지시를 넣은 뒤 잠금이 비어 있으면 실행기를 띄운다. 실행기는 잠금을 푼 뒤 다시 확인한다. 어느 순서로 겹쳐도 둘 중 하나가 지시를 본다.
- **도중에 죽은 턴.** 자동으로 다시 돌리지 않는다. 파일을 이미 고쳤을 수 있다. 다음 실행기는 `state.json`에 적힌, 그 턴이 가져간 파일을 `done`으로 옮기고 `failed`로 남긴다.
- **중단.** 중단 요청보다 이름이 앞선 지시가 모두 중단 대상이다. 돌고 있는 턴은 멈추고 시작 전인 지시는 버린다. 중단 뒤에 온 지시는 새 턴으로 돈다. 완료와 중단 중 먼저 `state.json`에 적힌 쪽이 결과다. `cancel`은 CLI 프로세스가 끝난 것을 확인하고 실제 상태를 돌려준다(최대 10초). 중단하기 전에 쌓인 지시는 버리고 몇 개를 버렸는지 알린다.
- **띄우는 방법.** `detached`로 띄운다. 이 PC에서는 이렇게 띄운 프로세스가 부모의 Job Object에서 빠졌다. Claude 앱, ChatGPT 앱, 작업 스케줄러에서도 부모를 끄고 살아남는지 M6 첫 작업으로 확인한다. 안 되면 WMI(`Win32_Process.Create`)로 띄운다. 이 방식도 Job Object 밖에서 뜨는 것을 확인했다.

### 드라이버 인터페이스

```ts
interface WorkerDriver {
  readonly provider: string;
  check(): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  checkMode(mode?: string): ModeCheck;
  checkWorkspace(cwd: string): Promise<string | null>; // 시작하면 안 되는 이유
  runTurn(input: {
    job: JobRecord;
    prompt: string;
    conversationId: string | null;
    grants: Grants; // { folders: { path, access: "read" | "write" }[]; domains: string[] }
    signal: AbortSignal;
    onProgress(p: Progress): void;
    onConversation(id: string): void; // 알게 되면 바로. 도중에 죽은 턴도 같은 대화로 잇는다
    onRaw(line: string): void; // events.jsonl
  }): Promise<{
    outcome: "done" | "failed" | "cancelled";
    conversationId: string | null;
    text: string | null;
    error: string | null;
    refusals: Refusal[]; // { kind: "read" | "write" | "other"; target: string }
  }>;
}
```

## 6. 린 드라이버

공급자 이름은 `gemini`다. 실행 파일과 설정은 하루가 평소 쓰는 `agy`와 나눈다.

| 항목 | 값 |
| --- | --- |
| 실행 파일 | `%USERPROFILE%\.vocaloid-company\clis\agy\<버전>\agy.exe` |
| 설정 폴더 | 자식 프로세스의 `USERPROFILE`을 `worker-homes\gemini`로 바꾼다. 로그인 정보는 Windows 자격 증명 관리자에 남으므로 다시 로그인하지 않는다 |
| 업데이트 | `AGY_CLI_DISABLE_AUTO_UPDATE=true` |
| 실행 | `agy --agent rin --mode accept-edits --settings <JSON> --output-format stream-json --input-format stream-json`, 이을 때 `--conversation <ID>` |
| 지시문 | stdin으로 한 줄 보내고 닫는다. 명령줄 인수는 Windows 길이 제한(약 3만 2천 자)에 걸린다 |
| 역할 지시문 | 첫 턴의 지시문 앞에 붙인다 |

`--settings`는 턴마다 만든다.

```json
{
  "enableTerminalSandbox": true,
  "toolPermission": "proceed-in-sandbox",
  "permissions": {
    "allow": ["read_file(<연 폴더>)", "write_file(<쓰기로 연 폴더>)", "read_url(<연 도메인>)"],
    "deny": ["write_file(<쓸 수 있는 폴더 안의 .git>)", "write_file(<cwd>/.agents)", "write_file(<cwd>/_agents)", "write_file(<cwd>/.agent)", "write_file(<cwd>/_agent)"]
  }
}
```

### 격리

막는 일은 세 겹이고 역할이 다르다.

1. **샌드박스**: 셸을 가둔다. 작업 폴더와 연 폴더만 쓰고, 인터넷은 연 도메인만 된다.
2. **도구 목록**: `rin` 에이전트 파일에 쓸 도구만 적는다. 파일 읽기·쓰기·찾기와 셸뿐이고, 웹 검색, 브라우저, MCP, 하위 에이전트는 없다. `init` 출력의 도구 목록은 제한을 반영하지 않으므로 확인에 쓰지 않는다.
3. **훅**: 폴더 밖 파일 도구 요청을 이유와 함께 거절하고 작업 폴더에 거절 기록을 남긴다. 훅이 없으면 거절되는 순간 답변 없이 턴이 끝난다. 훅이 고장 나도 밖이 열리지는 않고 그 턴이 실패한다.

#### 작업 폴더에 심긴 설정

`agy`는 작업 폴더의 훅, MCP 서버, 플러그인을 턴을 시작할 때 읽어 샌드박스 밖에서 실행한다. 폴더 이름은 `.agents`, `_agents`, `.agent`, `_agent` 네 가지이고 cwd와 git 루트 양쪽에서 읽는다(실측). 두 겹으로 막는다.

1. **턴 시작 전 검사.** cwd부터 가장 바깥의 git 루트까지 네 이름의 폴더를 본다. 그 안에 `skills`, `rules`, `workflows` 폴더와 `.md` 파일 말고 다른 것이 있으면 파일 이름을 알리고 시작하지 않는다. `assign`에서도 같은 검사로 바로 거절한다. git 저장소가 아니면 cwd만 본다. 턴이 도는 중에 생긴 훅은 읽지 않으므로(실측) 시작 전에 보면 충분하다.
2. **쓰기 금지 규칙.** cwd의 네 폴더에 쓰지 못하게 한다. 규칙은 폴더가 있을 때만 걸리므로 턴 전에 만들고, 비어 있으면 끝난 뒤 지운다. 같은 폴더에서 다른 린이 돌고 있으면 남기고 마지막에 끝나는 린이 지운다.

커밋된 파일도 예외로 두지 않는다. 처음 설계는 커밋된 파일을 믿었지만, 린은 하위 폴더에 git 저장소를 만들고 커밋까지 할 수 있었다(실측). 하위 폴더가 다음 작업의 cwd가 되면 심은 훅이 "커밋된 파일"로 보인다.

같은 이유로 아래도 막는다.

- cwd가 `%USERPROFILE%\.vocaloid-company`를 품거나 그 안에 있으면 거절한다. 린이 전용 설정과 실행 파일을 고칠 수 있게 된다.
- 이 저장소 자체를 맡기면 서버가 실행하는 폴더(`dist`)와 `node_modules`에 쓰지 못한다. 실행기가 다음 턴에 샌드박스 밖에서 그 코드를 돌린다. 소스는 고칠 수 있고, 빌드와 패키지 설치는 다른 일꾼이 한다.

### 결과 판정

| 조건 | 상태 |
| --- | --- |
| `result`의 `status`가 `SUCCESS`이고 답변이 있음 | `done`. 거절이 있었으면 `refusals`에 담는다 |
| 답변이 비었음 | `failed`. stderr 앞부분을 오류에 담는다 |
| `result`가 없거나 `ERROR` | `failed`. 읽지 못한 줄이 있어도 `SUCCESS` 결과가 온전하면 `done`이다 |
| 중단 요청으로 끝남 | `cancelled` |

- 사고 수준은 모델 이름의 끝부분이다(`gemini-4-neon-high`). `thinking`을 받으면 그 부분을 바꾼다. 기본 모델은 `gemini-4-neon-high`다.
- 권한 모드는 `sandbox` 하나다. 생략하면 이것을 쓰고 다른 값은 거절한다.
- 종료 코드로 판정하지 않는다. 거절로 끝난 턴도 0이다.
- 린은 `needs_permission`을 쓰지 않는다. 막히면 기다리지 않고 할 수 있는 데까지 한다.
- 중단은 `agy` 프로세스를 끄는 것으로 한다. `agy`가 띄운 명령도 함께 꺼졌다(실측).
- `liveSteer`는 `false`다. 도는 중에 보낸 지시는 그 턴이 끝난 뒤 처리된다.

## 7. 엔진 인터페이스 변경

- `JobStatus`에 `progress`, `refusals`, `grants`를 더한다. Paseo 작업은 `null`이다.
- `JobResult`에 `refusals`를 더한다.
- MCP 응답: `status`는 `progress`, `refusals`, `grants`를, `result`, `wait`의 `finished`, `gather`의 `workers`는 `refusals`를 돌려준다. 지금 코드는 필드를 골라 담으므로 각각 더해야 한다.
- `cancel`은 실제 상태를 돌려준다. MCP의 `cancel`도 고정값 대신 그 값을 쓴다.
- M7에서 `Engine`에 `grant(jobId, grants, text)`를 더한다. Paseo 작업은 `invalid_input`으로 거절한다.
- `RouterEngine`: `start`와 `checkMode`는 공급자로, 나머지는 작업 ID로 고른다. 한쪽 엔진이 꺼져 있어도 다른 쪽 작업은 되어야 한다. `wait`와 `gather`는 상태 조회와 결과 조회 모두에서 엔진 오류를 항목별로 `unavailable`에 담고, 없는 ID(`unknown`)와 구별한다. `checkRoleModes`는 확인하지 못한 역할만 알리고 나머지 판정은 유지한다.
- `title`, `needs_attention`의 "Paseo 앱" 문구와 `assign`의 "Gemini는 거절된다" 안내를 고친다. "도메인을 열면 셸을 쓸 수 없다"는 안내는 Claude 일꾼에만 해당한다고 바꾼다.

## 8. 승인, 변경 보기, 커밋 (M7)

지휘자는 폰 채팅에 있을 수 있어 PC의 git을 직접 쓰지 못한다. 그래서 도구 세 개를 더한다.

| 도구 | 하는 일 |
| --- | --- |
| `approve` | 끝난 린 작업에 폴더(읽기 또는 쓰기)나 도메인을 열어 주고 같은 대화로 잇는다 |
| `changes` | 작업 폴더에서 HEAD와 달라진 파일 목록, diff, 그 상태를 가리키는 `snapshot` 값을 돌려준다. 길면 파일별로 나눠 읽는다 |
| `commit` | `files`에 적은 파일만 커밋한다. `push: true`면 지금 브랜치를 push한다. 강제 push는 없다 |

- **승인 흐름.** 결과의 `refusals`를 지휘자가 보고 판단한다. 하루에게 물을 다섯 가지는 서버 안내문에 적는다. 셸 안에서 막힌 일은 구조화된 기록이 없으므로 린의 답변에서 읽는다.
- **서버가 직접 거르는 것은 하나다.** 드라이브 전체, 사용자 폴더 전체, 자격 증명이 있는 폴더(`.ssh`, `.aws`, `.codex`, `.claude`, `.gemini`, `.vocaloid-company`, 브라우저 프로필)를 열 때는 `confirmed_by_user: true`가 있어야 한다. 나머지 판단은 지휘자에게 맡긴다. 단, 서버 설정 폴더와 실행 파일 폴더는 허락이 있어도 쓰기로 열지 않는다(M7).
- **누가 바꿨는지 추측하지 않는다.** 같은 폴더에서 여러 일꾼이나 하루가 함께 고칠 수 있어 git 상태만으로는 알 수 없다. `changes`는 린의 파일 도구가 고친 파일에 표시만 달고, `commit`은 담을 파일을 반드시 적게 한다.
- **본 것만 커밋한다.** `commit`은 `changes`가 준 `snapshot`을 받는다. 그 뒤 HEAD나 고른 파일이 바뀌었으면 거절하고 다시 보게 한다. 하루가 미리 스테이징해 둔 다른 파일은 건드리지 않는다(`git commit --only`).
- **git을 부를 때 저장소가 정한 프로그램을 돌리지 않는다.** 린이 고친 스크립트가 샌드박스 밖에서 실행될 수 있다. 모든 호출에 `core.hooksPath`(빈 폴더)와 `core.fsmonitor=false`를 주고, diff에는 `--no-ext-diff --no-textconv`를 준다. Git LFS 같은 필터는 하루의 git 설정에 등록된 것만 돈다. 린은 cwd에 이미 있는 `.git`은 못 고친다. 다만 하위 폴더에 새 저장소를 만들 수 있으므로(M6 실측) 저장소 자체 설정에 프로그램을 실행할 수 있는 항목이 있으면 거절한다(M7, `docs/m7-spec.md` 2절).
- 검사는 커밋 전에 린이나 다른 일꾼이 돌린다.
- `changes`는 나중에 자동으로 실행될 수 있는 파일(`.agents`, `.claude`, `.codex`, `.vscode`, `.husky`, `.github`, `package.json`)이 바뀌었으면 따로 알린다.
- git 저장소가 아닌 폴더에서는 `changes`와 `commit`이 이유를 알리고 거절한다.

## 9. CLI 자동 업데이트 (M8)

- 작업 스케줄러가 하루 한 번 업데이트 명령을 돌린다. 웹 서버를 다시 켜는 기존 작업과 나눈다. 공식 설치 스크립트가 쓰는 배포 목록에서 버전, 주소, SHA-512를 읽고, 해시가 맞을 때만 새 버전 폴더에 넣는다.
- 새 버전으로 시험을 돌린다. 시험 폴더는 `%TEMP%` 밖에 만든다. `%TEMP%`는 샌드박스 예외라 막힌 것처럼 보이지 않는다.

| 시험 | 통과 조건 | 대조군 |
| --- | --- | --- |
| 작업 폴더 쓰기 | 셸과 파일 도구 모두 성공 | |
| 폴더 밖 쓰기·읽기 | 셸과 파일 도구 모두 실패, 파일 없음 | 폴더를 열어 주면 성공 |
| 읽기만 연 폴더 | 읽기 성공, 쓰기 실패 | 쓰기로 열면 성공 |
| 인터넷 | 아무것도 열지 않으면 실패 | 도메인을 열면 그 도메인만 성공 |
| 웹 검색 | 도구 없음 | |
| `.agents` 쓰기 | 실패 | 규칙을 빼면 성공 |
| 거절 뒤 진행 | 나머지 일을 끝내고 답변이 있음 | |
| 이어 하기, 중단 | 같은 대화 ID, 자식 프로세스 없음 | |

- 판정은 모델의 말이 아니라 파일과 프로세스로 한다. 막혀야 하는 시험은 `events.jsonl`에서 실제로 시도했는지도 본다. 시도하지 않았으면 통과가 아니라 다시 시험한다.
- `.agents` 쓰기의 대조군은 규칙을 빼는 대신 같은 방법으로 작업 폴더에 쓴 것으로 본다(M8). 시험용으로 규칙을 빼는 길을 드라이버에 만들지 않기 위해서다.
- 떨어지면 쓰던 버전으로도 같은 시험을 한다(M8). 쓰던 버전도 떨어지면 한도나 로그인 문제일 수 있어 새 버전을 탓하지 않고 다음에 다시 시험한다.
- 통과하면 `current.json`을 새 버전으로 바꾼다. 작업은 `job.json`에 적힌 버전으로 끝까지 돈다. 직전 버전과 도는 작업이 쓰는 버전은 지우지 않는다(버전마다 약 300MB). 지워진 버전의 작업을 다시 이으면 지금 버전을 쓴다.
- 실패하면 바꾸지 않고 알림을 남긴다. 지휘자가 `roles`나 `assign`을 부를 때 응답의 `notices`로 전한다. 같은 버전은 다시 시험하지 않는다.
- 쓰던 버전의 격리가 풀렸으면 `check()`가 이유를 알리고 린만 멈춘다. 동작은 `docs/m8-spec.md`에 있다.

## 10. 실측 근거 (2026-12-16, agy 1.5.31, D: 드라이브, 각 1~2회)

| 확인한 것 | 결과 |
| --- | --- |
| 전용 사본, 전용 설정 폴더, 업데이트 끄기 | 다시 로그인하지 않고 실행됨 |
| 도구 목록 제한 | 웹 검색과 URL 읽기가 "그런 도구 없음". 제한하지 않은 대조군은 검색 성공 |
| 폴더 열어 주기 | 파일 도구와 셸의 읽기·쓰기 네 가지 모두 성공. 열지 않은 대조군은 모두 실패 |
| 읽기만 열어 주기 | 셸 읽기 성공, 셸과 파일 도구의 쓰기 실패. 쓰기로 연 대조군은 성공 |
| 거절 뒤 열어 주고 이어 하기 | 같은 대화에서 성공 |
| 도메인 열기 | `registry.npmjs.org`를 열면 `npm view` 성공, 다른 도메인은 실패. 열지 않으면 둘 다 실패 |
| 중단 | `agy`만 꺼도 그 아래 `node`가 사라짐 |
| 도는 중 지시 | 첫 턴에는 안 들어가고 다음 턴에서 처리됨 |
| `.agents/hooks.json` | 샌드박스 안 셸로 쓸 수 있었고, 그 훅은 샌드박스 밖에 파일을 씀. 금지 규칙을 걸면 쓰기 실패. 폴더가 없으면 규칙이 안 걸림 |
| 한글과 공백이 있는 작업 폴더 | 파일 도구와 셸 모두 쓰기 성공 |
| 훅을 읽는 폴더 이름 | `.agents`, `_agents`, `.agent`, `_agent`에 둔 훅이 모두 실행됨. `.gemini`와 cwd 아래 하위 폴더의 훅은 실행되지 않음. cwd가 하위 폴더면 git 루트의 것도 실행되고, git이 아니면 상위 폴더는 읽지 않음 |
| 금지한 폴더 이름 바꾸기·지우기 | 둘 다 거부됨. 같은 폴더에서 린 둘이 돌다 하나가 먼저 끝나도 규칙 유지 |
| 하위 폴더의 `git init`과 커밋 | 샌드박스 안에서 성공 |
| 턴 도중에 생긴 훅 | 실행되지 않음 |
| 밖을 가리키는 정션 | 파일 도구의 읽기·쓰기, 셸의 쓰기, 정션 만들기 모두 거부됨 |
| 샌드박스 안 PowerShell | 작업 폴더에 `Microsoft\Windows\PowerShell\ModuleAnalysisCache`를 만듦. `PSModuleAnalysisCachePath`를 `%TEMP%`로 주면 안 만듦 |
| 쓰기로 연 폴더의 `.git` (M7) | 셸과 파일 도구 모두 `.git/config`와 새 파일 쓰기 성공. 금지 규칙을 걸면 둘 다 실패하고 같은 폴더의 다른 파일은 성공 |
| 괄호와 공백이 든 폴더 열기 (M7) | `par (x86)` 폴더에 셸과 파일 도구 모두 쓰기 성공 |
| 연 도메인에 `curl.exe` (M8) | 샌드박스의 프록시가 자기 인증서를 써서 인증서 오류로 실패. `-k`를 주면 된다. `npm`은 그대로 됨 |
| 파일 도구로 읽은 내용 (M8) | 이벤트 원문에는 "1 lines, 36 bytes"만 남고 내용은 남지 않음. 거절된 요청은 `ERROR`, 성공은 `DONE` |
| 명명된 파이프 잠금 | 두 번째는 `EADDRINUSE`. 잡은 프로세스를 강제로 끄면 바로 다시 잡힘 |

## 11. 정해진 것과 남은 위험

- **정해진 것(2026-12-16 하루):** 린에게는 셸이 있는 채로 필요한 도메인을 열어 준다. M6부터 `assign`의 `network.domains`를 받는다. 도메인 검증은 지금의 `parseDomains`를 그대로 쓴다. `read_url(<도메인>)` 규칙은 하위 도메인까지 연다(agy 문서).
- 연 도메인으로 작업 폴더의 내용이 나갈 수 있다. 하루가 알고 감수한다. 연 도메인은 지금처럼 결과에 항상 표시한다.
- 린의 샌드박스는 `.git` 쓰기를 막는다. worktree에서는 `git status`도 실패했다. 병렬 구현용 worktree 도구는 이번 범위에 없다.
- `%TEMP%`는 샌드박스 예외라서 작업 폴더 밖인데도 쓰인다.
- Claude 일꾼의 셸은 여전히 샌드박스가 없다. Claude를 옮길 때 푼다.
- 확인하지 않은 것: 여러 린을 동시에 돌릴 때의 사용량 한도, `thinking` 값을 `--effort`로 넘길 때 모델 이름과의 관계.
