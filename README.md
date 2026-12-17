# vocaloid-company

Claude 앱과 ChatGPT 앱에서 부르는 MCP 서버. 대화 중인 Claude나 GPT가 지휘자가 되어, PC에서 도는 Claude Code, Codex, Gemini(린) 일꾼에게 역할을 나눠 일을 맡긴다.

- 역할(모델, 권한, 지시문, 지휘용 메모)을 정해 두고 맡기기
- 서로 다른 일을 동시에, 또는 같은 일을 여러 명에게
- 작업마다 열 인터넷 도메인을 지정
- 막힌 일의 승인, 변경 확인, 커밋까지 채팅 안에서 처리

서버는 작업마다 실행기 프로세스를 하나 띄우고, 실행기가 일꾼 전용 CLI를 직접 실행한다. 따로 켜 둘 프로그램은 없다. 서버를 다시 켜도 도는 일과 승인 대기는 이어진다. 방향은 [docs/intent.md](docs/intent.md), 계획은 [docs/milestones.md](docs/milestones.md), 구조는 [docs/engine-design.md](docs/engine-design.md)에 있다.

## 설치

Windows PC 기준이다. 명령은 PowerShell에서 저장소 폴더를 열고 실행한다. 아래 예시의 저장소 위치는 `D:\haru\claude_code_project\vocaloid-company`다.

### 1. 준비물

- Node 22 이상, Git
- Codex CLI: `%LOCALAPPDATA%\Programs\OpenAI\Codex`에 설치된 것
- Antigravity CLI(`agy`): `%LOCALAPPDATA%\agy\bin\agy.exe`에 설치하고 한 번 로그인한 것
- Claude Code는 따로 설치하지 않아도 된다. `npm install`이 받는 Agent SDK에 `claude.exe`가 들어 있다.

쓰지 않을 일꾼의 CLI는 없어도 된다. 그 일꾼에게 맡길 때만 거절된다.

### 2. 서버 빌드

```powershell
npm install
npm run build
```

### 3. 일꾼 전용 CLI 설치

PC에 있는 CLI를 `%USERPROFILE%\.vocaloid-company\clis\<CLI>\<버전>\`에 복사한다. 평소 쓰는 CLI와 설정은 건드리지 않는다.

```powershell
npm run install:codex
npm run install:claude
npm run install:agy
```

| 명령 | 복사하는 것 | 크기 |
| --- | --- | --- |
| `install:codex` | 설치된 Codex의 배포 폴더 전체. 샌드박스 도우미가 함께 있어야 한다 | 약 590MB |
| `install:claude` | Agent SDK에 들어 있는 `claude.exe` | 약 320MB |
| `install:agy` | 설치된 `agy.exe` | 약 300MB |

CLI가 다른 곳에 있으면 경로를 준다. 예: `npm run install:codex -- "D:\tools\codex"`(배포 폴더). 새 버전으로 바꿀 때도 같은 명령을 다시 실행한다. 이미 맡긴 작업은 맡길 때의 버전으로 끝까지 돈다.

### 4. 일꾼 폴더와 로그인

Codex와 Claude 일꾼은 평소 쓰는 설정 대신 `%USERPROFILE%\.vocaloid-company\worker-homes\` 아래의 전용 폴더를 쓴다. 개인 설정에 있는 MCP 서버와 플러그인이 일꾼에게 넘어가지 않게 하기 위해서다. 이 폴더에는 MCP 서버와 플러그인을 넣지 않는다.

Codex: 폴더와 `config.toml`을 만들고 로그인한다.

```powershell
$env:CODEX_HOME = "$env:USERPROFILE\.vocaloid-company\worker-homes\codex"
New-Item -ItemType Directory -Force $env:CODEX_HOME
notepad "$env:CODEX_HOME\config.toml"
codex login
```

`config.toml`에는 아래 두 설정만 넣고 저장한 뒤 로그인한다. 첫째가 없으면 작업 폴더에 쓰지 못한다. 둘째는 ChatGPT 앱 커넥터가 일꾼에게 보이지 않게 한다.

```toml
[windows]
sandbox = "elevated"

[features]
apps = false
```

Claude: 3에서 설치한 `claude.exe`로 로그인한다.

```powershell
$env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\.vocaloid-company\worker-homes\claude"
New-Item -ItemType Directory -Force $env:CLAUDE_CONFIG_DIR
$clis = "$env:USERPROFILE\.vocaloid-company\clis\claude"
$version = (Get-Content "$clis\current.json" | ConvertFrom-Json).version
& "$clis\$version\claude.exe" auth login
```

Gemini(린)는 1의 `agy` 로그인을 함께 쓴다. 로그인 정보가 Windows 자격 증명 관리자에 있기 때문이다.

로그인이 끝나면 PowerShell 창을 닫는다. 위에서 바꾼 환경 변수가 남아 있으면 그 창에서 여는 `codex`와 `claude`도 일꾼 폴더를 쓴다.

### 5. 역할 파일

예시 역할 13개를 복사한다. 형식은 [역할](#역할)에 있다.

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.vocaloid-company\roles"
Copy-Item .\roles.example\*.md "$env:USERPROFILE\.vocaloid-company\roles\"
```

### 6. 앱에 붙이기

쓰는 앱에 맞게 하나 이상 고른다.

**Claude Code (PC, stdio)**

```powershell
claude mcp add vocaloid-company -- node D:/haru/claude_code_project/vocaloid-company/dist/main.js
```

**ChatGPT 데스크톱 앱 (PC, stdio)**

앱이 `~/.codex/config.toml`에 등록된 로컬 MCP 서버를 직접 실행한다. 터널과 키는 필요 없다. 4에서 쓴 창이 아닌 새 PowerShell 창에서 등록하고 앱을 다시 시작한다.

```powershell
codex mcp add vocaloid-company -- "C:/Program Files/nodejs/node.exe" D:/haru/claude_code_project/vocaloid-company/dist/main.js
```

앱의 **Settings → MCP servers → Add server → STDIO**에서 같은 명령을 넣어도 된다. 입력창에 `/mcp`를 치면 연결된 서버가 보인다. 도구 호출 제한은 기본 60초이고 Codex에서 부른 `wait`와 `gather`는 최대 45초라 그대로 쓴다.

**웹과 폰**은 [웹과 폰에서 쓰기](#웹과-폰에서-쓰기-cloudflare-access--tunnel)를 따른다.

### 7. 확인

앱에서 "roles를 부르고, codex, claude, gemini에게 각각 짧은 일을 맡겨 봐"라고 시킨다. 일꾼이 거절되면 이유와 다음에 할 일이 오류 문구에 나온다.

### 8. 일꾼 CLI 자동 업데이트 (선택)

```powershell
.\scripts\install-update-task.ps1
```

매일 06:00에 돌고, PC가 꺼져 있었으면 켠 뒤에 돈다. `agy`, `codex`, `claude`를 차례로 업데이트한다.

- 새 버전이 나오면 받아서 격리, 이어 하기, 중단을 진짜로 시험하고(CLI마다 몇 분, 그 공급자의 사용량을 조금 씀) 통과했을 때만 바꾼다.
- Claude는 저장소의 Agent SDK(JS)를 그대로 두고 `claude.exe`만 바꾼다. 새 `claude.exe`가 SDK와 맞지 않으면 시험에서 떨어지고 SDK를 올리라는 알림이 나온다.
- 떨어지면 쓰던 버전을 그대로 쓰고, 지휘자가 `roles`나 `assign`을 부를 때 `notices`로 알려 준다.
- 하나만 바로 돌리려면 `npm run update:agy`(또는 `update:codex`, `update:claude`), 떨어진 버전을 다시 시험하려면 뒤에 `-- --retry`를 붙인다.
- 기록은 `%USERPROFILE%\.vocaloid-company\logs\update.log`, 마지막 시험의 원문은 같은 폴더의 `selftest-<CLI>-<버전>.jsonl`에 있다. 등록을 지우려면 스크립트에 `-Remove`를 붙인다.

## 웹과 폰에서 쓰기 (Cloudflare Access + Tunnel)

ChatGPT와 Claude의 채팅에서(웹, 폰 포함) 쓰는 경로다. 두 앱이 같은 주소로 접속한다. 순서는 앱 → Cloudflare Access 로그인 → Cloudflare Tunnel → `127.0.0.1`의 HTTP 서버다. 서버는 요청마다 Access의 서명과 로그인한 이메일을 다시 확인한다. PC가 켜져 있어야 한다.

Access 애플리케이션을 먼저 만들고 터널을 나중에 연결한다. 순서를 지키면 로그인 없는 주소가 열리는 구간이 없다. 아래 예시는 `vc.tnmy.uk`를 쓴다.

1. Cloudflare **Zero Trust → Access controls → Applications**에서 Self-hosted 애플리케이션을 만든다. 주소는 `vc.tnmy.uk`, 정책은 본인 이메일만 Allow.
2. **Advanced settings**에서 **Managed OAuth**를 켜고 **Allowed redirect URIs**에 세 주소를 넣는다.
   - `https://claude.ai/api/mcp/auth_callback`
   - `https://chatgpt.com/connector/oauth/*`
   - `https://chatgpt.com/connector_platform_oauth_redirect`
3. `%USERPROFILE%\.vocaloid-company\http.json`을 만든다. 값이 하나라도 없거나 틀리면 서버가 뜨지 않는다. `port`를 생략하면 8734다.

   ```json
   {
     "public_hostname": "vc.tnmy.uk",
     "access_team_domain": "<팀 이름>.cloudflareaccess.com",
     "access_audience": "<애플리케이션의 AUD 태그>",
     "allowed_email": "<로그인하는 이메일>"
   }
   ```

4. 전용 터널과 DNS 레코드를 만든다.

   ```powershell
   cloudflared tunnel create vocaloid-company
   ```
   ```powershell
   cloudflared tunnel route dns vocaloid-company vc.tnmy.uk
   ```

5. `%USERPROFILE%\.vocaloid-company\cloudflared.yml`을 만든다.

   ```yaml
   tunnel: <터널 ID>
   credentials-file: C:\Users\<사용자>\.cloudflared\<터널 ID>.json
   ingress:
     - hostname: vc.tnmy.uk
       service: http://127.0.0.1:8734
     - service: http_status:404
   ```

6. 서버와 터널을 등록하고 시작한다. 로그온할 때마다 저절로 켜진다. 서버를 새로 빌드했으면 같은 명령을 다시 실행한다.

   ```powershell
   npm run build
   .\scripts\install-web-tasks.ps1 -Tunnel
   ```

7. 로그인하지 않은 요청이 401인지 확인한다. 401이 아니면 앱에 등록하지 않고 `.\scripts\install-web-tasks.ps1 -Remove`로 끈다.

   ```powershell
   curl.exe -i -X POST https://vc.tnmy.uk/mcp
   ```

8. 앱에 등록한다. 주소는 `https://vc.tnmy.uk/mcp`, 인증은 OAuth다.
   - ChatGPT: 웹의 [Plugins](https://chatgpt.com/plugins)에서 더하기 버튼 → **Add custom MCP server**. 새 대화에서 `@`로 고른다.
   - Claude: [커넥터 화면](https://claude.ai/customize/connectors)에서 사용자 지정 커넥터로 추가한다.

서버 로그는 `%USERPROFILE%\.vocaloid-company\logs\http.log`에 있다. 인증이 거부된 이유도 여기에 남는다.

맡기기, 지시 덧붙이기, 중단, 승인, 커밋은 ChatGPT가 확인을 받는다. 확인 창의 "이 대화에서 기억"을 켜면 그 대화에서는 묻지 않고 PC에 일을 맡긴다.

## 도구

도구는 열네 개다. 지휘자는 `roles` → `assign` 또는 `assign_many` → `wait`(남은 ID로 반복) → 필요하면 `result` 순서로 쓴다. 같은 리뷰를 여러 명에게 맡길 때는 `assign_same` → `gather`(`still_running`이 빌 때까지 반복)를 쓴다. 승인 요청이 오거나 일이 막히면 `approve`로 처리하고 다시 `wait`를 부른다. 일이 끝나면 `changes` → `commit`이다.

| 도구 | 하는 일 |
| --- | --- |
| `roles` | 역할 목록과 지휘용 메모(`when_to_use`), 잘못된 역할 파일과 이유, 읽은 폴더 |
| `assign` | 일꾼 하나에게 일을 맡기고 바로 작업 ID를 돌려준다. `role`과 `provider` 중 하나만 넣는다. `network.domains`로 열 도메인을 정한다 |
| `assign_many` | 서로 다른 일 1~10개를 동시에 맡긴다. 한 항목이 실패해도 나머지는 시작한다 |
| `wait` | 맡긴 일 중 하나라도 끝나거나 승인을 요청하면 돌아온다. 한 번에 최대 200초(Claude 앱) 또는 45초(그 밖) |
| `assign_same` | 같은 지시를 일꾼 2~5명에게 맡긴다. 지시 끝에 지적 목록 형식(```findings JSON 블록)을 붙인다 |
| `gather` | 맡긴 일이 전부 끝날 때까지 기다린 뒤 지적을 같은 위치(같은 파일, 3줄 이내)끼리 묶어 몇 명이 짚었는지와 함께 돌려준다. 형식을 어긴 답변은 원문으로 따로 준다 |
| `status` | 상태(running, needs_permission, done, failed, cancelled), 기다리는 승인 요청(`approvals`), 진행 상황, 거절된 요청(`refusals`), 열어 준 권한(`grants`, `network`) |
| `result` | 끝난 일의 마지막 답변. 기다리지 않는다 |
| `steer` | 진행 중인 일에 지시를 덧붙이거나 끝난 일을 같은 대화로 잇는다 |
| `cancel` | 진행 중인 일을 중단하고 실제 상태를 돌려준다 |
| `approve` | 승인 요청 하나에 답한다. 또는 끝난 작업에 폴더나 도메인을 열어 주고 같은 대화로 잇는다 |
| `usage` | 공급자와 모델별로 일꾼이 쓴 토큰 수. 최근 몇 시간(`hours`, 기본 24) 또는 작업 ID로 센다. 구독 한도의 남은 양은 아니다 |
| `changes` | 작업 폴더에서 마지막 커밋과 달라진 파일, diff, `snapshot`을 돌려준다 |
| `commit` | `changes`로 본 파일 중 고른 것만 커밋하고, `push: true`면 지금 브랜치를 올린다 |

`steer`의 `delivery`가 `applied`면 도는 일꾼에게 전했거나 새 턴을 시작한 것이다. `queued`면 접수했지만 전달을 아직 확인하지 못한 것이다. 같은 지시를 다시 보내지 않는다.

## 일꾼별로 되는 것과 막히는 것

| | `codex` | `claude`, 도메인을 열지 않음 | `claude`, 도메인을 엶 | `gemini`(린) |
| --- | --- | --- | --- | --- |
| 셸 | 샌드박스 안에서 자유 | 자유. 샌드박스가 없다 | 없음. 서브에이전트에도 없다 | 샌드박스 안에서 자유 |
| 작업 폴더 안 쓰기 | 됨 | 됨. `.claude`의 설정과 `.mcp.json`은 파일 도구로 못 고친다 | 왼쪽과 같음 | 됨. `.git`과 `.agents` 같은 설정 폴더는 못 고친다 |
| 작업 폴더 밖 쓰기 | 막힘. 필요하면 승인을 요청한다 | 파일 도구는 거절. 셸로는 써진다 | 거절 | 거절 |
| 작업 폴더 밖 읽기 | 됨 | 됨. 로그인 정보 폴더는 파일 도구로 못 읽는다 | 거절 | 거절 |
| 인터넷 | 막힘. 승인한 명령만 된다 | 웹 도구는 없음. 셸로 나가는 것은 막지 못한다 | 연 도메인만 웹 도구(`WebFetch`)로 읽음 | 셸에서 연 도메인과 하위 도메인만 |
| 웹 검색 | 없음 | 없음 | 없음 | 없음 |
| `network.domains` | 거절 | 해당 없음 | 받음 | 받음 |
| 막혔을 때 | 승인을 요청하면 `needs_permission`으로 멈춘다. 요청하지 않으면 다른 방법으로 계속 | 거절하고 계속 | 거절하고 계속 | 거절하고 계속 |
| 도는 중 `steer` | 바로 전달 | 바로 전달 | 바로 전달 | 턴이 끝난 뒤 처리 |
| `mode` | `auto` | `acceptEdits` | `acceptEdits` | `sandbox` |

- 웹을 읽는 일꾼에게 셸을 주지 않는다. 웹 페이지에 속은 일꾼이 PC에서 명령을 실행하지 못하게 하기 위해서다. 린은 샌드박스가 셸을 작업 폴더와 연 도메인 안에 가두므로 둘 다 준다.
- 승인을 자동으로 건너뛰는 모드(Codex `auto-review`와 `full-access`, Claude `auto`와 `bypassPermissions`)는 거절한다.
- 거절된 요청은 `refusals`에 남는다. 셸 안에서 막힌 일과 처음부터 주지 않은 도구를 부른 일은 남지 않을 수 있어 일꾼의 답변도 함께 본다.
- Codex 일꾼에게는 `%USERPROFILE%\.agents\skills`의 개인 스킬이 보인다.
- 서버 설정 폴더(`%USERPROFILE%\.vocaloid-company`)를 품거나 그 안에 있는 폴더는 작업 폴더로 쓸 수 없다.

## 승인

### Codex의 승인 요청

Codex가 샌드박스 밖에서 명령을 실행하거나 파일을 고치겠다고 요청하면 일이 멈추고 상태가 `needs_permission`이 된다.

1. `wait`, `gather`의 `needs_attention`이나 `status`의 `approvals`에 요청이 나온다. 명령 전체, 실행 폴더, 고칠 파일, 이유, 시한이 들어 있다.

   ```json
   {
     "request_id": "req-1a2b3c4d",
     "kind": "command",
     "command": "npm install",
     "cwd": "D:\\proj",
     "files": [],
     "host": null,
     "reason": "패키지 설치",
     "requested_at": "2026-12-17T01:00:00.000Z",
     "expires_at": "2026-12-17T02:00:00.000Z"
   }
   ```

2. `approve`에 `job_id`, `request_id`, `decision`을 넣어 한 건씩 답한다.

   ```json
   { "job_id": "vc-...", "request_id": "req-1a2b3c4d", "decision": "deny", "text": "이미 설치돼 있다" }
   ```

3. 응답의 `applied`가 true면 이 답이 적용된 것이다. 같은 `job_id`로 다시 `wait`를 부른다.

- `allow`는 그 요청 하나에만 적용된다. 허용한 명령은 샌드박스 밖에서 돌아 모든 폴더와 인터넷에 닿는다.
- `deny`의 `text`는 거절 이유로 일꾼에게 전해지고 `refusals`에도 남는다. 일꾼은 다른 방법으로 계속한다. `allow`에는 `text`를 넣을 수 없다.
- 1시간 안에 답하지 않으면 거절하고 일을 계속한다.
- 웹 페이지를 읽는 명령은 거절하도록 지휘자에게 안내한다. 서버가 명령의 글자를 보고 막지는 않는다.

### 끝난 작업에 폴더와 도메인 열기

Claude와 린은 막히면 기다리지 않고 할 수 있는 데까지 한다. 결과의 `refusals`와 답변을 보고 필요한 범위만 연다. Codex에는 폴더만 열 수 있다.

```json
{ "job_id": "vc-...", "folders": [{ "path": "D:\\shared\\data", "access": "read" }], "text": "이어서 끝내라" }
```

- 연 것은 그 작업에만 적용되고, 같은 작업을 이어 시키는 동안 유지된다. `status`의 `grants`에 나온다.
- Claude에 도메인을 열면 그 작업에서는 그때부터 셸을 쓸 수 없다.
- 린과 Codex는 쓰기로 연 폴더 안의 `.git`을 고칠 수 없다.
- 서버 설정 폴더와 서버의 실행 코드(`dist`, `node_modules`)는 쓰기로 열 수 없다. Codex와 Claude에는 그것을 품은 이 저장소 전체도 쓰기로 열 수 없다.

### 하루에게 먼저 묻는 일

열지 말지, 허용할지 말지는 지휘자가 판단한다. 아래 다섯 가지는 채팅에서 사용자(하루)에게 먼저 묻는다.

1. 복구할 수 없는 삭제·덮어쓰기와 강제 push
2. 배포·공개·메일·메시지·댓글처럼 남이 보게 되는 일
3. 결제·유료 API·가입·로그인 정보 변경
4. 비밀번호·키·개인 문서 접근(읽기 포함)
5. 관리자 권한·레지스트리·자동 실행·보안 설정·프로그램 설치와 삭제 등 PC 설정 변경

서버가 직접 확인을 요구하는 것은 하나다. 드라이브나 사용자 폴더 전체, 로그인 정보가 있는 폴더(`.ssh`, `.claude`, 브라우저 프로필 등)를 열거나 그 안의 파일 변경을 허용하려면 `confirmed_by_user: true`가 있어야 한다. 없으면 `confirmation_required`로 거절한다. 명령은 이 검사를 받지 않는다.

## 변경 보기와 커밋

- 작업 ID나 폴더 경로로 부른다. 어느 일꾼이 일한 폴더에서도 된다.
- `changes`를 본 뒤 고른 파일이나 커밋이 바뀌었으면 `commit`이 거절하고 다시 보게 한다. 미리 스테이징해 둔 다른 파일은 그대로 남는다.
- 저장소의 git 훅(husky 등)은 돌지 않는다. 일꾼이 고친 스크립트가 샌드박스 밖에서 실행되지 않게 하기 위해서다. 검사는 커밋 전에 일꾼에게 시킨다.
- push는 https와 ssh 원격에만, 지금 브랜치와 같은 이름으로 한다. 강제 push는 없다. Git LFS를 쓰는 저장소는 PC에서 push한다.
- 저장소 자체 설정에 프로그램을 실행할 수 있는 항목(`filter.*`, `core.sshCommand`, `include.path` 등)이 있으면 `unsafe_repository`로 거절한다.

## 작업별 인터넷

도메인은 기본으로 하나도 열리지 않는다. `assign`, `assign_many`의 항목, `assign_same`(최상위 한 개, 모든 일꾼에 같은 값)에 `network`를 넣어 작업마다 연다.

```json
"network": { "domains": ["docs.python.org", "github.com"] }
```

- 도메인 이름만 받는다. 최대 20개. 대문자, 앞뒤 공백, 끝의 점은 정리하고 같은 값은 하나로 합친다.
- 웹 전체(`*`, `*.com`), 와일드카드(`*.python.org`), 주소(`https://a.com`, `a.com/path`, `a.com:443`), IP 주소, `localhost`는 `invalid_network`로 거절한다.
- `claude`는 적은 이름과 정확히 같은 호스트만 읽는다. 하위 도메인은 따로 적는다.
- `gemini`(린)는 적은 도메인과 그 하위 도메인에 접속한다. 패키지 설치에 쓴다. 작업 폴더의 내용이 연 도메인으로 나갈 수는 있다.
- `codex`는 도메인을 받지 않는다. 넣으면 거절한다. `assign_same`에 `codex`를 섞고 도메인을 넣으면 `codex`만 시작하지 못한다.

출력의 `network`는 그 작업에 연 도메인이다. 나중에 `approve`로 더한 도메인도 들어간다. `{"domains": []}`는 연 도메인이 없다는 뜻이지 인터넷을 쓰지 않았다는 뜻은 아니다. 도메인을 열지 않은 `claude`의 셸과 승인한 Codex 명령이 인터넷에 나간 것은 여기에 남지 않는다.

| 도구 | `network`가 나오는 위치 |
| --- | --- |
| `assign` | 최상위 |
| `assign_many`, `assign_same` | `results[]`의 성공 항목 |
| `status`, `result` | 최상위 |
| `wait` | `finished[]` 항목 |
| `gather` | `workers[]` 항목 |

## 쓸 때 알아 둘 것

- 커밋은 일꾼에게 시키지 않는다. 지휘자가 `commit`으로 한다.
- `thinking`은 일꾼마다 값이 다르다. `claude`는 low, medium, high, xhigh, max이고 다른 값이면 일이 실패한다. `gemini`는 low, medium, high, xhigh다.
- 모델을 생략하면 `claude`는 `claude-opus-5-5`, `gemini`는 `gemini-4-neon-high`, `codex`는 Codex가 기본으로 정한 모델을 쓴다.
- 답변한 뒤에도 남은 Claude의 백그라운드 명령은 10분 뒤에 끄고 답변 끝에 적는다. Codex는 답변이 끝나면 남은 명령을 바로 끈다.
- 린의 작업 폴더(git 저장소면 루트까지)의 `.agents`, `_agents`, `.agent`, `_agent`에 훅, MCP 설정, 플러그인이 있으면 시작하지 않는다. 샌드박스 밖에서 실행되기 때문이다. `skills`, `rules`, `workflows`, `.md`는 있어도 된다.
- 린의 작업 폴더를 `%TEMP%` 아래에 두지 않는다. 샌드박스가 `%TEMP%` 전체를 열어 둔다.
- 작업 기록은 `%USERPROFILE%\.vocaloid-company\jobs\`에 남고, 끝난 지 30일이 지나면 지워진다. 문제를 볼 때는 작업 폴더의 `events.jsonl`을 본다.

## 역할

역할은 Markdown 파일 하나다. 파일 이름이 역할 이름이고(영어 소문자, 숫자, 하이픈), 일꾼 이름이 아니라 맡는 일로 짓는다. 본문이 일꾼에게 주는 기본 지시문이다.

```markdown
---
provider: codex
model: gpt-6.2-astra
thinking: medium
mode: auto
when_to_use: 설계와 범위가 정해진 구현을 맡길 때 쓴다.
---
너는 구현 담당이다. 지시받은 범위 안에서 코드를 고치고 테스트를 돌린다.
```

| 필드 | 필수 | 내용 |
| --- | --- | --- |
| `provider` | 예 | `codex`, `claude`, `gemini`(린) |
| `when_to_use` | 예 | 지휘자가 역할을 고를 때 읽는 메모 |
| `model` | 아니오 | 생략하면 공급자 기본 모델 |
| `thinking` | 아니오 | 사고 수준. 생략하면 공급자 기본값 |
| `mode` | 아니오 | 권한 모드. 보통 생략한다. 쓸 수 있는 값은 `codex`의 `auto`, `claude`의 `acceptEdits`, `gemini`의 `sandbox`뿐이고 다른 값은 거절된다 |

역할 파일에는 인터넷 칸이 없다. 인터넷은 작업마다 지휘자가 `network`로 정한다.

역할 폴더는 `%USERPROFILE%\.vocaloid-company\roles\`다. 예시 역할은 14개다.

| 묶음 | 역할 |
| --- | --- |
| 설계 | architect |
| 파악 | investigator, analyst |
| 만들기 | engineer, engineer-light(간단한 작업), engineer-online(인터넷이 필요한 작업), troubleshooter, tester(Gemini), tester-gpt(대신) |
| 검증 | reviewer-gpt, reviewer-claude, reviewer-gemini(기본 리뷰는 셋을 함께), reviewer-deep(큰 변경에 추가), auditor |

큰 작업은 architect가 틀 코드와 설계 메모를 남기고, engineer와 tester가 그것을 보고 동시에 일하고, 리뷰 역할과 auditor가 확인하는 순서로 맡긴다.

파일을 고치면 다음 도구 호출부터 반영된다. 서버를 다시 시작하지 않아도 된다. 잘못된 파일은 `roles` 도구의 `invalid`에 이유와 함께 나온다.

| 환경 변수 | 내용 |
| --- | --- |
| `VOCALOID_ROLES_DIR` | 역할 폴더를 바꾼다 |
| `VOCALOID_HOME` | 작업 기록, 전용 CLI, 일꾼 설정을 두는 폴더. 기본 `%USERPROFILE%\.vocaloid-company` |
| `VOCALOID_WAIT_MAX_SECONDS` | Claude 앱이 아닌 곳에서 부른 `wait`·`gather` 한 번의 상한(초). 기본 45. Claude 앱(이름에 claude나 anthropic이 든 클라이언트)은 200초 |

## 개발

```powershell
npm run check
```

작업 규칙은 [AGENTS.md](AGENTS.md)에 있다. 지금 도는 서버와 실행기가 이 저장소의 `dist`와 `node_modules`를 쓰므로, 일하는 중에는 `npm run build`와 `npm install`을 돌리지 않는다. 다시 빌드한 뒤에는 앱을 다시 시작하고, 웹용 서버는 `.\scripts\install-web-tasks.ps1 -Tunnel`을 다시 실행한다.
