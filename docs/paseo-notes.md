# Paseo 분석 요약

2026-12-14, [getpaseo/paseo](https://github.com/getpaseo/paseo) 커밋 `0089a8f` 기준. 전체 분석: [Paseo 구조 분석과 새 오케스트레이션 MCP 설계 방향](https://claude.ai/artifact/11UB1BDLz5tkMGHFkQ3Ps4).

## 구조

- PC에 상주하는 데몬(기본 `127.0.0.1:6767`)이 에이전트 CLI를 직접 실행한다. 앱과 CLI는 WebSocket으로 붙는 화면이다.
- 공급자 연결: Claude Code는 Anthropic Agent SDK, Codex는 `codex app-server`(JSON-RPC), Gemini CLI·Cursor 등은 ACP 범용 어댑터. 인증은 각 CLI가 한다.
- 대화 기록은 데몬의 SQLite(`~/.paseo/paseo.db`)에 저장한다.

## 엔진 인터페이스 참고 지점

`packages/server/src/server/agent/agent-sdk-types.ts`

- `AgentClient`: `createSession`, `resumeSession`, `fetchCatalog`, `isAvailable`
- `AgentSession`: `startTurn`, `steerActiveTurn`, `interrupt`, `subscribe`, `respondToPermission`, `setMode`, `setModel`, `close`
- `AgentCapabilityFlags`: 공급자가 되는 기능을 스스로 밝힌다. 예: steer를 못 하는 공급자에게 보낸 steer는 대기열로 바뀐다.

## 오케스트레이션 참고 지점

- 일 맡기기는 비동기다. `create_agent`, `send_agent_prompt`는 기다리지 않고 반환한다.
- 메시지는 받는 에이전트마다 순서 보장 대기열을 둔다. `activeTurnBehavior`: `queue` / `steer` / `interrupt`.
- 완료 알림(`notifyOnFinish`)은 Paseo가 띄운 지휘 에이전트에게만 간다. 외부 MCP 클라이언트는 `get_agent_status`, `get_agent_activity`로 직접 확인해야 한다.
- 권한 상한: `create-agent-mode.ts`의 `checkModeCeiling`. 지휘 에이전트보다 넓은 권한 모드로 하위 에이전트를 만들 수 없다.
- 에이전트 프로필: 공급자, 모델, 모드, 사고 수준, 시스템 프롬프트, When to use 메모. `public-docs/agent-profiles.md`.
- 여러 에이전트 결과는 별도 취합 에이전트 없이 지휘 에이전트가 중재한다 (`skills/paseo-committee`).

## 우리와 다른 점

- Paseo MCP(`/mcp/agents`)는 루프백 전용이고 에이전트별 토큰으로만 인증한다. Claude 앱·ChatGPT 앱에서 바로 붙일 수 없다. 이 저장소가 그 다리를 만든다.
- 작업별 인터넷 도메인 개념이 없다. Claude Code는 샌드박스 `network.allowedDomains`를 받고, Codex 샌드박스는 `network_access` 켜기·끄기만 있다.

## 실측 (2026-12-14, Paseo 앱 데몬, SDK 0.21.3)

- 데몬은 Paseo 데스크톱 앱 안에서 돈다. PATH에 `paseo` CLI는 없다. 로컬 연결에 비밀번호가 필요 없었다.
- 꺼진 포트에 붙으면 `Transport closed (code 1006)` 오류가 바로(수 ms) 난다.
- `agents.create`는 0.6초 안에 `running` 상태로 돌아온다. Codex `gpt-6.3-astra` low로 짧은 답은 약 5초.
- 끝난 에이전트에 `waitForFinish`를 부르면 기다리지 않고(1ms) 마지막 답변을 준다.
- `cancelAgent` 뒤 상태는 `idle`, `lastMessage`는 null이다. 완료와 상태값으로 구분되지 않는다.
- Codex steer(`activeTurnBehavior: "steer"`)는 진행 중 턴에 바로 반영됐다(영수증 `{}`). Codex 능력 표시에는 `supportsActiveTurnSteering`이 없다.
- 없는 공급자는 `listModes`가 `Unknown provider` 오류를 준다. 없는 모델은 생성은 되고 곧 `error` 상태가 된다.
- 권한 모드 단계: Claude `plan`(planning), `default`(safe), `acceptEdits`·`auto`(moderate), `bypassPermissions`(dangerous). Codex `auto`·`auto-review`(moderate), `full-access`(dangerous). Gemini(antigravity) `default`·`plan`(safe), `accept-edits`(moderate), `auto`·`full-access`(dangerous).

### M2 실측 (2026-12-14, 같은 데몬, SDK 0.21.3)

시스템 프롬프트. `agents.create`의 `config.systemPrompt`에 "Always start your answer with the word PINEAPPLE."를 넣고 "What is 2+2?"를 물었다. 사고 수준은 모두 low, 공급자마다 1회씩이다.

| 공급자 / 모델 | systemPrompt 있음 | 대조군 (없음) |
| --- | --- | --- |
| codex / `gpt-5.6-luna` | `PINEAPPLE 2+2는 4야.` | `2+2는 4야.` |
| claude / `claude-haiku-5-5` | `PINEAPPLE, 2+2 is 4.` | `2 더하기 2는 4야, 이 정도는 천재인 나한테 맡겨!` |
| antigravity / `gemini-4-hydrogen` | `PINEAPPLE 2+2 equals 4.` | `2 + 2 equals 4.` |

- 세 공급자 모두 `config.systemPrompt`가 일꾼에게 닿는다. 대조군에는 PINEAPPLE이 없다. 걸린 시간은 5~8초.
- 대조군 답변의 말투로 보아 Codex와 Claude 일꾼은 하루의 전역 지침 파일(말투 설정)도 읽는다. 역할 지시문은 그 위에 더해진다.

중단 라벨.

- `cancelAgent` 뒤 `DaemonClient.updateAgent(id, { labels: { "vocaloid-company-cancelled": "true" } })`를 부르면 라벨이 기존 라벨에 합쳐진다. 중단 라벨 하나만 보냈는데 `vocaloid-company=job` 라벨이 남았다. 바꿔치기가 아니다.
- 연결을 닫고 새 클라이언트로 붙어 `refresh`하면 중단한 에이전트의 라벨에 `vocaloid-company-cancelled=true`가 있다. 대조군(중단하지 않은 에이전트)의 라벨에는 없다. 상태는 둘 다 `idle`이다.
- 어댑터로도 확인했다. `PaseoEngine`으로 중단한 뒤 새 `PaseoEngine` 인스턴스에서 읽은 상태는 `cancelled`, 대조군은 `done`이다.
- 중단한 Codex 에이전트에 steer를 보내면 새 턴이 돌고 답변이 나온다(영수증 `applied`). 어댑터가 라벨을 `false`로 되돌린 뒤 상태는 `done`이었다.
- 확인하지 못한 것: Paseo 앱(데몬) 자체를 껐다 켠 뒤에도 라벨이 남는지. 새 연결까지만 확인했다. `updateAgent`는 `cancelAgent`와 같은 내부 경로(`internal/daemon-client`)다.

### M2 완료 확인 (2026-12-14)

- 빌드한 서버를 stdio MCP 클라이언트로 붙여 `assign_many`로 역할 3개(implementer=Codex, reviewer=Claude, reader=Gemini)를 동시에 맡겼다. `wait`를 반복해 끝난 순서(reader 15초, implementer 17초, reviewer 25초)대로 결과를 받았다.
- Codex `auto` 모드: 작업 폴더에 파일을 쓰는 셸 명령마다 "현재 폴더가 읽기 전용"이라며 승인을 요청했다(`needs_permission`). 같은 지시를 `auto-review` 모드로 주면 승인 없이 파일을 만들고 끝났다.
- 중단한 일을 새 서버 프로세스에서 조회하면 `cancelled`였다. 같은 시점에 Paseo 상태는 `idle`(라벨이 없으면 done으로 읽히는 값)이었다.

### M4 실측 (2026-12-14, Paseo v0.21.3, codex-cli 0.177.4, Claude Code 2.1.346, Windows 11)

`agents.create`의 `config.providerOptions`(공급자별 옵션)와 `config.toolPolicy`(데몬이 권한 요청에 답하는 방식)로 시험했다. 옵션 형식은 Paseo `providers/claude/options.ts`, `providers/codex/options.ts`(v0.21.3)를 따른다. 대상은 example.com(허용)과 www.wikipedia.org(대조군)이다. 실측 스크립트는 저장소에 넣지 않았다.

Codex (모델 gpt-6.2-astra, low).

| 설정 | 웹 검색 도구 | 셸 curl | 권한 상승 |
| --- | --- | --- | --- |
| `auto-review`, 옵션 없음 | 있음, 동작 | 막힘(exit 1) | 요청하면 자동 검토자가 승인, 샌드박스 밖에서 200 |
| `web_search: "disabled"` | 없음 | 막힘 | 위와 같음 (승인됨) |
| 위 + `approval_policy: "never"` | 없음 | 막힘 | 요청 불가 |
| 위 + `approval_policy: {granular: 모두 false}` | 없음 | 막힘 | 자동 거절 |

- Paseo 경유 Codex는 `sandbox_mode`를 넣지 않으면 작업 폴더에 쓰지 못한다(`apply_patch` 거부). M2의 "읽기 전용" 현상과 같다. 같은 폴더에서 `codex exec --sandbox workspace-write`(Paseo 없이)는 쓴다.
- `sandbox_mode: "workspace-write"`, `sandbox_workspace_write.writable_roots: [cwd]`, `approval_policy: "never"`, `web_search: "disabled"`이면 `apply_patch`로 파일을 쓰고, curl은 막히고, 권한 상승 요청은 생기지 않는다. 같은 설정에서 `approval_policy`만 빼면(auto-review) 상승이 승인되어 curl이 200이다.
- `granular`는 다섯 필드(`sandbox_approval`, `rules`, `mcp_elicitations`, `request_permissions`, `skill_approval`)를 모두 넣어야 한다. 하나라도 빠지면 Codex가 설정 오류로 시작하지 않는다.
- 네트워크: `sandbox_mode`를 넣지 않고 `network_access: true`만 주면 연결이 `Bad access`로 막힌다(exit 7). `sandbox_mode`와 `writable_roots`를 함께 주면 TCP 연결은 되지만 HTTPS가 실패한다(exit 35, `--ssl-no-revoke`를 줘도 같다).
- 도메인 프록시(`features.network_proxy.domains`): 허용하지 않은 도메인은 "domain is not on the allowlist"로 막힌다(Paseo 경유·직접 실행 모두). 허용한 도메인도 HTTPS가 실패한다(exit 35). 직접 실행에서 프록시 없이 `network_access: true`만 주면 example.com이 200이었다. 프록시를 거친 연결이 실패하는 원인은 확인하지 못했다.

MCP 서버 상속.

- Paseo 경유 일꾼은 하루의 전역 설정에 있는 MCP 서버와 플러그인을 그대로 쓴다. Codex 일꾼(안전 설정: 쓰기 폴더 지정, `approval_policy: "never"`, 웹 검색 끔)이 본 MCP 네임스페이스는 15개였다(agy_relay, claude_relay, paseo, node_repl, cua_repl, discord, codex_apps 등).
- `~/.codex/config.toml`에서 `default_tools_approval_mode = "approve"`인 `agy-relay`, `claude-relay`는 승인 없이 불렸다(정보 조회 도구로만 시험). `paseo`의 `list_agents`는 "approval policy is never"로 거절됐다. `node_repl`은 실행됐지만 `fetch`가 실패했다.
- Codex `providerOptions` 형식에는 `mcp_servers` 칸이 없어 일꾼별로 MCP 서버를 뺄 수 없다.

일꾼 전용 공급자 (`~/.paseo/config.json`의 `agents.providers`).

- `vc-codex`(`extends: "codex"`, `env.CODEX_HOME` = 전용 폴더)와 `vc-claude`(`extends: "claude"`, `env.CLAUDE_CONFIG_DIR` = 전용 폴더)를 추가했다. 두 폴더 모두 따로 로그인해야 한다(로그인 전에는 Codex 401, Claude "Not logged in").
- 처음 상태에서 Codex 일꾼에게 `mcp__codex_apps`, `mcp__codex_security`, `mcp__paseo`가 보였고, 전용 폴더에 Windows 샌드박스 설정이 없어 `apply_patch`가 "writing outside of the project"로 거절됐다. Claude 일꾼에게는 claude.ai 계정 커넥터(Gmail, Slack, Google Drive 등 약 200개 도구)와 `paseo` MCP가 보였다.
- 보강: 두 공급자에 `paseoTools: {enabled: false}`, `vc-claude`에 `env.ENABLE_CLAUDEAI_MCP_SERVERS = "false"`, 전용 Codex `config.toml`에 `[windows] sandbox = "elevated"`, `[features] apps = false`.
- 보강 뒤: Codex 일꾼의 MCP는 `mcp__codex_security` 하나, `apply_patch` 쓰기 성공, curl 막힘(exit 7), 권한 상승 없음. Claude 일꾼의 MCP는 pdf-viewer 플러그인 3개와 `claude-code-remote` 1개(모두 승인 필요라 자동 거절 대상), 파일 쓰기 성공, example.com 200, wikipedia와 검색 거절.
- Gemini용 `vc-gemini`(`extends: "acp"`, `command: ["agy","acp"]`, `env.USERPROFILE` = 전용 폴더, 폴더 안에 읽기 전용 커스텀 에이전트와 권한 deny 규칙)는 효과가 없었다. ACP의 `edit`로 파일이 써졌고 최종 답변이 비었다. 항목을 설정에서 뺐다.

Claude (모델 claude-haiku-5-5, `acceptEdits`).

- 옵션 없음: `WebSearch`가 승인 요청을 띄우고 멈춘다(`needs_permission`).
- `settings.permissions: {allow: ["WebFetch(domain:example.com)"], deny: ["WebSearch"]}`와 `toolPolicy: {preapproved: [], unmatched: "deny"}`: example.com은 가져오고, wikipedia는 "Not allowed"로 거절되고, `WebSearch`는 도구 목록에서 빠진다. 셸(Bash, PowerShell)은 모든 명령이 거절된다.
- 일꾼은 하루의 전역 서브에이전트(`web-fetch`)를 불러 썼다. 서브에이전트의 도구도 같은 권한 규칙을 받았다.
- Claude Code 샌드박스(`sandbox.network.allowedDomains`)는 네이티브 Windows에서 동작하지 않는다(공식 문서: macOS, Linux, WSL2만). 셸 명령의 네트워크를 도메인으로 제한할 수단이 없다.

Gemini (antigravity, gemini-4-neon).

- `accept-edits`: 셸 명령은 승인 요청을 띄운다. `search_web`은 승인 없이 돈다. `toolPolicy`의 `unmatched: "deny"`로도 막히지 않는다. 도메인 제한 수단은 찾지 못했다.
- `default`(safe 단계): `write_file`이 승인 없이 파일을 썼다. `toolPolicy`의 거절도 걸리지 않았다.
- `plan`: 셸과 `search_web`이 실패하고, 계획을 쓰는 중간 메시지에서 턴이 끝났다.
- 작업 폴더 밖 쓰기: `default` 모드 일꾼이 작업 폴더 밖 절대 경로에 `write_file`로 파일을 만들었다. 승인 요청은 없었다. 폴더 밖 파일도 `read_file`로 읽었다.
- 유튜브 링크 요약: 기본 도구로는 영상을 보지 못한다. 셸을 허용하면 `gemini-api` CLI(설치 안 됨)를 찾고, 셸을 막으면 `search_web`으로 페이지 글만 모아 답했다. 영상에서만 나오는 내용(마지막 PR 줄 수)은 모른다고 답했다.

### M4 개정 실측 (2026-12-15)

- `vc-codex`, 모드 `auto`, `approval_policy: "on-request"`(나머지 잠금 설정 같음): `apply_patch` 쓰기는 승인 없이 됐다. 샌드박스 안 curl은 실패했고, 일꾼이 권한 상승을 요청하자 Paseo 승인 요청(`CodexBash`)이 떴다.
- `vc-claude`, `acceptEdits`, `allow: ["WebFetch(domain:example.com)"]`, deny 없음, `toolPolicy: {preapproved: [], unmatched: "ask"}`: 파일 쓰기와 example.com 읽기는 승인 없이 됐다. wikipedia `WebFetch`는 Paseo 승인 요청이 됐다.

## 외부 앱의 MCP 지원 (2026-12-14 확인)

- ChatGPT: 개발자 모드에서 원격 MCP(SSE, streamable HTTP), OAuth 또는 무인증, Secure MCP Tunnel. `readOnlyHint`가 없는 도구는 쓰기로 보고 확인을 받는다. [문서](https://developers.openai.com/api/docs/guides/developer-mode)
- Gemini 웹 앱: 커스텀 앱으로 MCP 서버 URL을 붙일 수 있으나 미국, 18세 이상, 영어, 개인 계정만. [문서](https://support.google.com/gemini/answer/17209137)
