# vocaloid-company

Claude 앱과 ChatGPT 앱에서 부르는 MCP 서버. 대화 중인 Claude나 GPT가 지휘자가 되어, PC에서 도는 Claude Code, Codex, Gemini(린) 일꾼에게 역할을 나눠 일을 맡긴다.

- 역할(모델, 권한, 지시문, 지휘용 메모)을 정해 두고 맡기기
- 서로 다른 일을 동시에, 또는 같은 일을 여러 명에게
- 작업마다 열 인터넷 도메인을 지정

Codex와 Claude는 [Paseo](https://github.com/getpaseo/paseo) 데몬으로, 린은 자체 엔진으로 돌린다. 현재 M8(린의 CLI 자동 업데이트)까지 구현했다. 계획은 [docs/milestones.md](docs/milestones.md), 방향은 [docs/intent.md](docs/intent.md).

## 개발

Node 22 이상.

```sh
npm install
npm run check
```

## Claude Code에 붙이기 (로컬 stdio)

Codex와 Claude 일꾼을 쓰려면 Paseo 앱이 켜져 있어야 한다. 린은 Paseo 없이 돈다([린 준비](#린gemini-준비)). 데몬 주소가 기본값(`ws://127.0.0.1:6767/ws`)과 다르면 `PASEO_URL`, 비밀번호가 있으면 `PASEO_PASSWORD`를 넘긴다.

```sh
npm run build
claude mcp add vocaloid-company -- node D:/haru/claude_code_project/vocaloid-company/dist/main.js
```

## ChatGPT 데스크톱 앱에 붙이기 (로컬 stdio)

ChatGPT 데스크톱 앱은 `~/.codex/config.toml`에 등록된 로컬 MCP 서버를 직접 실행한다. 터널과 키는 필요 없다. 빌드한 뒤 한 번 등록하고 앱을 다시 시작한다.

```powershell
npm run build
codex mcp add vocaloid-company -- "C:/Program Files/nodejs/node.exe" D:/haru/claude_code_project/vocaloid-company/dist/main.js
```

앱의 **Settings → MCP servers → Add server → STDIO**에서 같은 명령을 넣어도 된다. 입력창에 `/mcp`를 치면 연결된 서버가 보인다. 도구 호출 제한은 기본 60초이고 `wait`·`gather`는 최대 45초라 그대로 쓴다.

## 웹과 폰에서 쓰기 (Cloudflare Access + Tunnel)

ChatGPT와 Claude의 채팅에서(웹, 폰 포함) 쓰는 경로다. 두 앱이 같은 주소로 접속한다. 순서는 앱 → Cloudflare Access 로그인 → Cloudflare Tunnel → `127.0.0.1`의 HTTP 서버다. 서버는 요청마다 Access의 서명과 로그인한 이메일을 다시 확인한다. PC가 켜져 있어야 하고, Codex와 Claude 일꾼을 쓰려면 Paseo 앱도 켜져 있어야 한다.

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

맡기기, 지시 덧붙이기, 중단, 권한 열기, 커밋은 ChatGPT가 확인을 받는다. 확인 창의 "이 대화에서 기억"을 켜면 그 대화에서는 묻지 않고 PC에 일을 맡긴다.

## 도구

도구는 열세 개다. 지휘자는 `roles` → `assign` 또는 `assign_many` → `wait`(남은 ID로 반복) → 필요하면 `result` 순서로 쓴다. 같은 리뷰를 여러 명에게 맡길 때는 `assign_same` → `gather`(`still_running`이 빌 때까지 반복)를 쓴다. 린이 막히면 `approve`로 열어 주고 다시 `wait`, 일이 끝나면 `changes` → `commit`이다.

| 도구 | 하는 일 |
| --- | --- |
| `roles` | 역할 목록과 지휘용 메모(`when_to_use`), 잘못된 역할 파일과 이유, 읽은 폴더 |
| `assign` | 일꾼 하나에게 일을 맡기고 바로 작업 ID를 돌려준다. `role`과 `provider` 중 하나만 넣는다. `network.domains`로 열 도메인을 정한다 |
| `assign_many` | 서로 다른 일 1~10개를 동시에 맡긴다. 한 항목이 실패해도 나머지는 시작한다 |
| `wait` | 맡긴 일 중 하나라도 끝나면 답변과 함께 돌아온다. 한 번에 최대 45초 |
| `assign_same` | 같은 지시를 일꾼 2~5명에게 맡긴다. 지시 끝에 지적 목록 형식(```findings JSON 블록)을 붙인다 |
| `gather` | 맡긴 일이 전부 끝날 때까지 기다린 뒤 지적을 같은 위치(같은 파일, 3줄 이내)끼리 묶어 몇 명이 짚었는지와 함께 돌려준다. 형식을 어긴 답변은 원문으로 따로 준다 |
| `status` | 상태(running, needs_permission, done, failed, cancelled), 공급자 능력, 연 도메인(`network`) |
| `result` | 끝난 일의 마지막 답변. 기다리지 않는다 |
| `steer` | 진행 중인 일에 지시를 덧붙인다 |
| `cancel` | 진행 중인 일을 중단하고 실제 상태를 돌려준다 |
| `approve` | 끝난 린 작업에 폴더(읽기 또는 쓰기)나 도메인을 열어 주고 같은 대화로 잇는다 |
| `changes` | 작업 폴더에서 마지막 커밋과 달라진 파일, diff, `snapshot`을 돌려준다 |
| `commit` | `changes`로 본 파일 중 고른 것만 커밋하고, `push: true`면 지금 브랜치를 올린다 |

### 권한 열어 주기

- 열지 말지는 지휘자가 판단한다. 드라이브나 사용자 폴더 전체, 로그인 정보가 있는 폴더(`.ssh`, `.claude`, 브라우저 프로필 등)는 하루에게 물은 뒤 `confirmed_by_user: true`로 부른다.
- 연 것은 그 작업에만 적용되고, 같은 작업을 이어 시키는 동안 유지된다. `status`의 `grants`에 나온다.
- 쓰기로 연 폴더 안의 `.git`은 고칠 수 없다. 서버 설정 폴더는 쓰기로 열 수 없다.

### 변경 보기와 커밋

- 작업 ID나 폴더 경로로 부른다. Codex와 Claude가 일한 폴더에서도 된다.
- `changes`를 본 뒤 고른 파일이나 커밋이 바뀌었으면 `commit`이 거절하고 다시 보게 한다. 미리 스테이징해 둔 다른 파일은 그대로 남는다.
- 저장소의 git 훅(husky 등)은 돌지 않는다. 일꾼이 고친 스크립트가 샌드박스 밖에서 실행되지 않게 하기 위해서다. 검사는 커밋 전에 일꾼에게 시킨다.
- push는 https와 ssh 원격에만, 지금 브랜치와 같은 이름으로 한다. 강제 push는 없다. Git LFS를 쓰는 저장소는 PC에서 push한다.
- 저장소 자체 설정에 프로그램을 실행할 수 있는 항목(`filter.*`, `core.sshCommand`, `include.path` 등)이 있으면 `unsafe_repository`로 거절한다.

## 작업별 인터넷

인터넷은 기본으로 꺼져 있다. `assign`, `assign_many`의 항목, `assign_same`(최상위 한 개, 모든 일꾼에 같은 값)에 `network`를 넣어 작업마다 연다.

```json
"network": { "domains": ["docs.python.org", "github.com"] }
```

- `network`를 생략하거나 `domains`가 빈 배열이면 웹 읽기 도구는 꺼진다. 이때 `claude`는 셸(Bash, PowerShell)을 승인 없이 쓴다. 셸에서 인터넷으로 나가는 것까지는 막지 못한다.
- 도메인 이름만 받는다. 최대 20개. 대문자, 앞뒤 공백, 끝의 점은 정리하고 같은 값은 하나로 합친다.
- 웹 전체(`*`, `*.com`), 와일드카드(`*.python.org`), 주소(`https://a.com`, `a.com/path`, `a.com:443`), IP 주소, `localhost`는 `invalid_network`로 거절한다. 웹은 지휘자가 고른 사이트만 읽는다.
- `claude`는 웹 읽기 도구(`WebFetch`)로 연 도메인을 승인 없이 읽는다. 대신 그 작업에는 셸이 없다. 웹 페이지에 속은 일꾼이 PC에서 명령을 실행하지 못하게 하기 위해서다.
- `gemini`(린)는 샌드박스 안 셸에서 연 도메인과 그 하위 도메인에 접속한다. 패키지 설치에 쓴다. 셸이 작업 폴더와 연 도메인 안에 갇혀 있어 둘을 함께 준다. 작업 폴더의 내용이 연 도메인으로 나갈 수는 있다.
- `codex`에는 도메인을 미리 열 수 없다. 도메인을 넣으면 거절한다. 샌드박스 안의 셸에는 인터넷이 없다.
- `claude`의 허용 밖 요청(웹 검색, 다른 도메인, 작업 폴더 밖 파일 수정 등)은 묻지 않고 거절한다. 일꾼은 거절된 요청을 마지막 답변에 적도록 안내받는다.
- `codex`의 샌드박스 밖 실행은 승인 요청이 된다. 일은 `needs_permission`으로 멈추고, 하루가 Paseo 앱에서 승인하거나 거절한다. 지휘자는 승인할 수 없다.
- 권한 요청을 사람 대신 자동으로 승인하는 모드(Codex `auto-review`, Claude `auto`)는 거절한다.
- 잠금 설정 없이 시작한 작업(M4 이전 작업)에는 `steer`를 보낼 수 없다. 새로 맡긴다.

출력의 `network`는 맡길 때 미리 열어 준 도메인이다. 그 뒤 하루가 Paseo 앱에서 개별 승인한 접근은 들어가지 않는다. `{"domains": []}`는 미리 연 도메인이 없다는 뜻, `null`은 M4 이전에 맡긴 일이라 기록이 없다는 뜻이다.

| 도구 | `network`가 나오는 위치 |
| --- | --- |
| `assign` | 최상위 |
| `assign_many`, `assign_same` | `results[]`의 성공 항목 |
| `status`, `result` | 최상위 |
| `wait` | `finished[]` 항목 |
| `gather` | `workers[]` 항목 |

## 일꾼 전용 공급자

서버는 일꾼을 Paseo의 기본 공급자가 아니라 일꾼 전용 공급자로 돌린다. 지휘자와 역할 파일은 `codex`, `claude`를 쓰고, 서버가 Paseo에 보낼 때 `codex`는 `vc-codex`로, `claude`는 `vc-claude`로 바꾼다. 상태 출력의 `provider`는 다시 `codex`, `claude`로 보인다.

전용 공급자는 MCP 서버와 플러그인이 없는 별도 설정 폴더를 쓴다. 기본 공급자로 돌리면 하루의 전역 설정에 있는 MCP 서버와 플러그인이 일꾼에게 그대로 넘어가기 때문이다.

`~/.paseo/config.json`의 `agents.providers`에 두 항목이 있어야 한다. `label`은 Paseo 앱에 보일 이름이다. `%USERPROFILE%` 자리에는 실제 홈 폴더 경로를 적는다.

```json
{
  "agents": {
    "providers": {
      "vc-codex": {
        "extends": "codex",
        "label": "Codex (vocaloid-company)",
        "env": { "CODEX_HOME": "%USERPROFILE%\\.vocaloid-company\\worker-homes\\codex" },
        "paseoTools": { "enabled": false }
      },
      "vc-claude": {
        "extends": "claude",
        "label": "Claude (vocaloid-company)",
        "env": {
          "CLAUDE_CONFIG_DIR": "%USERPROFILE%\\.vocaloid-company\\worker-homes\\claude",
          "ENABLE_CLAUDEAI_MCP_SERVERS": "false"
        },
        "paseoTools": { "enabled": false }
      }
    }
  }
}
```

- `paseoTools.enabled: false`: Paseo가 일꾼에게 자기 도구(에이전트 만들기, 터미널 등)를 주지 않게 한다.
- `ENABLE_CLAUDEAI_MCP_SERVERS: "false"`: claude.ai 계정에 붙인 커넥터(Gmail, Slack, Drive 등)를 일꾼에게 주지 않는다.

전용 Codex 폴더에는 `config.toml`을 두고 아래 두 설정만 넣는다. 첫째가 없으면 작업 폴더에 쓰지 못하고, 둘째가 없으면 ChatGPT 앱 커넥터가 일꾼에게 보인다(2026-12-14 실측).

```toml
[windows]
sandbox = "elevated"

[features]
apps = false
```

두 폴더에는 MCP 서버와 플러그인을 넣지 않는다. 폴더마다 로그인을 한 번 한다. `claude`가 열리면 `/login`을 입력한다.

```powershell
$env:CODEX_HOME = "$env:USERPROFILE\.vocaloid-company\worker-homes\codex"; codex login
$env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\.vocaloid-company\worker-homes\claude"; claude
```

- 전용 공급자가 없으면 `assign`은 "Paseo에 일꾼용 공급자 vc-codex(또는 vc-claude)가 없습니다"로 거절하고, `roles`는 그 역할을 `invalid`에 넣는다.
- Paseo를 거치는 Gemini(`antigravity`)는 거절한다. 웹 검색을 끌 수 없고 파일 쓰기를 가둘 수 없기 때문이다(2026-12-14 실측, [docs/paseo-notes.md](docs/paseo-notes.md)). `gemini`를 쓴다.

## 린(Gemini) 준비

Antigravity CLI(`agy`)를 설치하고 한 번 로그인한 PC에서 아래를 한 번 실행한다. 지금 설치된 `agy`를 `%USERPROFILE%\.vocaloid-company\clis\agy\<버전>\`에 복사한다. 평소 쓰는 `agy`와 설정은 건드리지 않고, 다시 로그인하지 않아도 된다.

```powershell
npm run install:agy
```

그다음 하루 한 번 자동 업데이트를 등록한다. 매일 06:00에 돌고, PC가 꺼져 있었으면 켠 뒤에 돈다.

```powershell
npm run build
.\scripts\install-update-task.ps1
```

- 새 버전이 나오면 받아서 격리, 이어 하기, 중단을 진짜로 시험하고(약 5분, Gemini 사용량을 조금 씀) 통과했을 때만 바꾼다. 도는 작업은 시작할 때의 버전으로 끝까지 돈다.
- 떨어지면 쓰던 버전을 그대로 쓰고, 지휘자가 `roles`나 `assign`을 부를 때 `notices`로 알려 준다.
- 바로 돌리려면 `npm run update:agy`, 드라이버를 고친 뒤 떨어진 버전을 다시 시험하려면 `npm run update:agy -- --retry`를 쓴다.
- 기록은 `%USERPROFILE%\.vocaloid-company\logs\update.log`, 마지막 시험의 원문은 같은 폴더의 `selftest-agy-<버전>.jsonl`에 있다. 등록을 지우려면 스크립트에 `-Remove`를 붙인다.

쓰는 법과 제한:

- 역할이나 `assign`의 `provider`에 `gemini`를 쓴다. 모델을 생략하면 `gemini-4-neon-high`이고, `thinking`(low, medium, high, xhigh)을 주면 그 수준으로 바꾼다.
- 작업 폴더 안에서는 자유롭게 고치고 명령을 실행한다. 폴더 밖과 인터넷은 막힌다. 막힌 파일 요청은 결과의 `refusals`에, 셸에서 막힌 일은 답변에 나온다. 필요하면 `approve`로 연다.
- 웹 검색은 없다. 커밋하지 않는다. 커밋은 지휘자가 `commit`으로 한다.
- 작업 폴더(git 저장소면 루트까지)의 `.agents`, `_agents`, `.agent`, `_agent`에 훅, MCP 설정, 플러그인이 있으면 시작하지 않는다. 샌드박스 밖에서 실행되기 때문이다. `skills`, `rules`, `workflows`, `.md`는 있어도 된다.
- 작업 폴더를 `%TEMP%` 아래에 두지 않는다. 샌드박스가 `%TEMP%` 전체를 열어 둔다.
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
| `mode` | 아니오 | 권한 모드. 생략하면 파일 수정은 되고 위험 단계는 아닌 모드. claude의 `default`에서는 파일 수정 도구가 거절된다. 위험 단계 모드와 자동 승인 모드(Codex `auto-review`, Claude `auto`)는 거절된다 |

역할 파일에는 인터넷 칸이 없다. 인터넷은 작업마다 지휘자가 `network`로 정한다.

역할 폴더는 `%USERPROFILE%\.vocaloid-company\roles\`다. 예시 역할 파일 13개를 복사해 시작한다.

| 묶음 | 역할 |
| --- | --- |
| 설계 | architect |
| 파악 | investigator, analyst |
| 만들기 | engineer, engineer-light(간단한 작업), engineer-online(인터넷이 필요한 작업), troubleshooter, tester |
| 검증 | reviewer-gpt, reviewer-claude, reviewer-gemini(기본 리뷰는 셋을 함께), reviewer-deep(큰 변경에 추가), auditor |

큰 작업은 architect가 틀 코드와 설계 메모를 남기고, engineer와 tester가 그것을 보고 동시에 일하고, 리뷰 역할과 auditor가 확인하는 순서로 맡긴다.

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.vocaloid-company\roles"
Copy-Item D:\haru\claude_code_project\vocaloid-company\roles.example\*.md "$env:USERPROFILE\.vocaloid-company\roles\"
```

파일을 고치면 다음 도구 호출부터 반영된다. 서버를 다시 시작하지 않아도 된다. 잘못된 파일은 `roles` 도구의 `invalid`에 이유와 함께 나온다.

| 환경 변수 | 내용 |
| --- | --- |
| `VOCALOID_ROLES_DIR` | 역할 폴더를 바꾼다 |
| `VOCALOID_HOME` | 작업 기록, 전용 `agy`, 린 설정을 두는 폴더. 기본 `%USERPROFILE%\.vocaloid-company` |
| `VOCALOID_WAIT_MAX_SECONDS` | `wait` 한 번의 상한(초). 기본 45 |
