# M7 명세: 권한 열어 주기, 변경 보기, 커밋

2026-12-16 작성. 방향은 `docs/engine-design.md` 8절이다. 이 문서는 도구의 입출력과 지켜야 할 동작을 정한다. 테스트 작성자는 이 문서를 기준으로 쓴다.

## 1. `approve`

입력: `job_id`, `folders?: { path, access: "read" | "write" }[]`(최대 10개), `domains?: string[]`, `text?`, `confirmed_by_user?`. 출력: `{ job_id, state: "running", grants }`. `grants`는 지금까지 연 것 전체다.

| 상황 | 결과 |
| --- | --- |
| `folders`와 `domains`가 모두 비었음 | `invalid_input` |
| 폴더가 절대 경로가 아니거나 없거나 파일임 | `invalid_input` |
| 도메인 형식이 틀림 | `invalid_network` (`assign`과 같은 검사) |
| 드라이브 전체, 사용자 폴더 전체나 그 상위, 로그인 정보 폴더(`.ssh`, `.aws`, `.codex`, `.claude`, `.gemini`, `.vocaloid-company`, 브라우저 프로필 등)나 그것을 품은 폴더 | `confirmed_by_user: true`가 없으면 `confirmation_required`. 엔진에 아무것도 보내지 않는다 |
| 작업이 아직 도는 중 | `invalid_input` |
| Codex나 Claude 작업 | `invalid_input` |
| 쓰기로 연 폴더가 이 서버의 설정 폴더(`VOCALOID_HOME`)를 품거나 그 안에 있음, 또는 실행 파일 폴더(`dist`, `node_modules`) 안에 있음 | 하루가 허락했어도 `invalid_input`. 읽기는 된다 |
| 쓰기로 연 폴더가 실행 파일 폴더를 품음 (이 저장소 자체를 연 경우) | 열린다. 그 폴더에만 쓰기 금지 규칙을 건다. cwd가 이 저장소일 때와 같다 |

- 엔진: `Engine.grant(jobId, grants, text): Promise<Grants>`. 폴더 경로는 실제 경로(realpath)로 바꿔 저장한다.
- 합치기(`mergeGrants`): 폴더는 경로로, 도메인은 값으로 합친다. 쓰기로 연 폴더는 읽기로 다시 열어도 쓰기로 남는다. 읽기로 연 폴더를 쓰기로 열면 쓰기가 된다.
- 연 것과 지시는 inbox의 지시 파일 하나에 함께 담는다(`JobStore.addPrompt(jobId, text, grants?)`). 중단 요청으로 지시를 버리면 연 것도 함께 버린다.
- 턴이 시작되면 `state.json`의 `grants`에 합쳐지고 그 뒤 턴에도 이어진다. 같은 대화 ID로 잇는다.
- 드라이버: `WorkerDriver.checkGrants(grants): Promise<string | null>`. `grant`와 턴 시작 때 모두 본다.

### 쓸 수 있는 폴더 안의 `.git`

`agy`는 cwd 바로 아래의 `.git`만 지켜 준다. 쓰기로 연 폴더의 `.git/config`는 고쳐졌다(실측). 그래서 쓸 수 있는 폴더(cwd와 쓰기로 연 폴더)에서 깊이 3까지 `.git`을 찾아 쓰기 금지 규칙을 건다(`findGitDirs(root)`, `node_modules`는 보지 않음). 훅은 경로에 `.git` 조각이 있는 쓰기를 이유와 함께 거절한다.

### 린이 고친 파일

훅이 허락한 파일 도구 쓰기의 절대 경로를 `VC_EDITS` 파일에 한 줄씩(JSON 문자열) 남긴다. 작업의 `edited`에 턴을 넘어 쌓이고 `status`에 나온다. Paseo 작업은 `null`이다.

## 2. 저장소 열기 (`changes`, `commit` 공통)

- `job_id`와 `cwd` 중 하나만 받는다. 둘 다 있거나 둘 다 없으면 `invalid_input`.
- git 저장소가 아니면 `not_a_repository`.
- 저장소 자체 설정(local, worktree)에 프로그램을 실행할 수 있거나 목록에 없는 항목이 있으면 `unsafe_repository`. 예: `filter.*`, `core.sshCommand`, `core.worktree`, `include.path`, `credential.*`, `remote.<이름>.receivepack`, `hook.*`, `gpg.*`, `gc.recentObjectsHook`. 흔한 설정(`remote.<이름>.url`, `branch.*`, `user.*`, `core.autocrlf` 등)은 통과한다. 하루의 전역 설정은 보지 않는다.
- `core.hooksPath`와 `core.fsmonitor`는 거절하지 않고 덮어쓴다. 저장소의 훅, fsmonitor, 외부 diff, textconv는 어떤 호출에서도 실행되지 않는다.
- 작업 폴더에 `git.exe`가 있어도 실행하지 않는다.

## 3. `changes`

입력: `job_id?`, `cwd?`, `snapshot?`, `file?`, `offset?`. 읽기 전용 표시가 있다.

출력(전체): `{ root, branch, head, snapshot, total_files, autorun_files, files[] }`. `files[]` 항목:

| 필드 | 내용 |
| --- | --- |
| `path` | 저장소 최상위 기준, 구분자 `/` |
| `kind` | `added`, `modified`, `deleted`, `type_changed`, `conflicted`, `nested_repository`, `linked_folder`(정션), `submodule` |
| `untracked` | git이 아직 모르는 파일 |
| `committable` | 뒤의 네 종류는 `false` |
| `additions`, `deletions` | 줄 수. 모르면 `null` |
| `edited_by_worker` | `job_id`의 일꾼이 파일 도구로 고쳤으면 `true`, 그 기록에 없는 파일은 `false`. `cwd`로 불렀거나 기록하지 않는 엔진(Paseo)이면 `null` |
| `autorun` | 경로에 `.agents`, `.claude`, `.codex`, `.vscode`, `.husky`, `.github` 등이 있거나 이름이 `package.json`, `.mcp.json` |
| `diff`, `diff_omitted` | diff 또는 뺀 이유(`binary`, `too_large`, `read_separately`) |

- cwd가 하위 폴더면 그 안의 변경만 나온다. `path`는 그래도 최상위 기준이다.
- 스테이징 여부와 관계없이 HEAD와 작업 폴더를 비교한다. `.gitignore`에 걸린 파일은 나오지 않는다. 커밋이 없는 저장소에서도 된다.
- 링크와 정션은 따라가지 않고 가리키는 곳만 보인다.
- 응답 하나의 diff 합계는 30,000자까지다. 넘는 파일은 `read_separately`. 파일은 300개까지 보이고, 안 보인 파일은 커밋할 수 없다.
- `snapshot`과 `file`을 함께 넣으면 그 파일만 `{ snapshot, path, diff, diff_omitted, next_offset }`으로 준다. 조각을 이으면 전체 diff가 된다. 한쪽만 넣으면 `invalid_input`. 처음 본 뒤 그 파일, HEAD, 브랜치가 바뀌었으면 `snapshot_changed`.
- 인덱스와 작업 폴더를 바꾸지 않는다.

## 4. `commit`

입력: `job_id?`, `cwd?`, `files?`, `message?`, `snapshot?`, `push?`. 출력: `{ root, branch, head, commit, files, push, push_error? }`.

- `files`에 적은 파일만 커밋한다. 새 파일과 삭제도 된다. 출력의 `files`는 커밋에 실제로 들어간 파일이다.
- 미리 스테이징된 다른 파일은 스테이징된 채 남고 커밋에 들어가지 않는다.
- 고른 파일, HEAD, 브랜치가 `changes` 뒤에 바뀌었으면 `snapshot_changed`. 고르지 않은 파일이 바뀐 것은 상관없다.
- 목록에 없는 파일, `committable`이 `false`인 항목, 없는 `snapshot`, 다른 저장소의 `snapshot`은 `invalid_input`.
- 커밋이 실패하면 `git_failed`이고 인덱스는 부르기 전과 같다.
- `push: true`면 커밋 뒤 지금 브랜치를 같은 이름으로 올린다. `push`에 `{ remote, url, branch }`가 나온다. 주소에 든 사용자 이름과 토큰은 지운다. 강제 push는 하지 않는다.
- 커밋은 됐는데 push가 실패하면 오류가 아니라 `push: null`과 `push_error: { error, message }`로 알린다.
- `files`와 `message` 없이 `push: true`만 넣으면 push만 한다. 이때 실패는 오류다.
- push는 https와 ssh 원격에만 된다. 로컬 경로로 올리면 받는 저장소의 훅이 실행되기 때문이다. 테스트는 `createServer`의 `pushProtocols: ["file"]`로 연다.
- LFS 파일이 있는 저장소는 push를 거절한다. 훅을 끄므로 파일 본체가 올라가지 않는다.

## 5. 서버 옵션

`createServer(engine, { companyHome?, pushProtocols? })`. `companyHome`에 `snapshots\`(7일 보관)와 빈 훅 폴더 `empty-hooks\`를 둔다. 테스트는 임시 폴더를 준다.
