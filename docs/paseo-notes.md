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

## 외부 앱의 MCP 지원 (2026-12-14 확인)

- ChatGPT: 개발자 모드에서 원격 MCP(SSE, streamable HTTP), OAuth 또는 무인증, Secure MCP Tunnel. `readOnlyHint`가 없는 도구는 쓰기로 보고 확인을 받는다. [문서](https://developers.openai.com/api/docs/guides/developer-mode)
- Gemini 웹 앱: 커스텀 앱으로 MCP 서버 URL을 붙일 수 있으나 미국, 18세 이상, 영어, 개인 계정만. [문서](https://support.google.com/gemini/answer/17209137)
