# Claude Agent SDK 직접 실행 실측 (2026-12-17)

- SDK 0.3.351, 함께 설치된 claude.exe 2.1.351, Node 26.13.0, Windows 11. 모델은 claude-haiku-5-5다(model 생략 시험만 예외).
- 대부분 한 번씩만 돌렸다. 판정 근거는 `events/*.jsonl`(이벤트 원문)과 실제로 생긴 파일이다. 화면 출력은 `out_t*.txt`에 있다.
- **저장소의 `driver.ts`, `mapping.ts`, `paseo-notes.md`는 읽지 못했다.** Read와 Grep이 권한 규칙으로 거절됐다. 그래서 지금 코드나 M4 실측과의 비교는 없다. 권한 규칙은 지시문에 적힌 (가), (나)를 기준으로 했다. `sdk.d.ts`도 읽지 않았으므로 아래 옵션 이름은 실제로 돌려서 통한 것만 적었다.

## 결론

1. 두 권한 규칙 모두 옮길 수 있다. `tools`로 도구 목록을 줄이고, PreToolUse 훅으로 웹 도메인을 판정하고, `canUseTool`로 폴더 밖 파일을 판정하는 조합이다. 서브에이전트를 거쳐도 막혔다.
2. `canUseTool`만으로는 빠지는 것이 있다. 미리 허용된 도구, settings의 allow 규칙, 내장 허용 사이트(docs.python.org)는 콜백을 부르지 않는다. 훅은 실행 가능한 도구 호출 모두에서 불렸다.
3. `WebFetch`는 본체에서 쓸 수 없고 서브에이전트에서만 된다. 도메인을 여는 일에는 `Task`를 꼭 남겨야 한다.
4. `abortController`와 `close()`는 도는 셸의 자식 프로세스를 남긴다. 도는 턴에 건 `interrupt()`와 `taskkill /T /F`는 남기지 않았다.
5. resume 때 systemPrompt를 바꿔 줘도 기본값에서는 첫 턴의 것이 계속 쓰인다.
6. 프로젝트 `.claude/settings.json`의 훅은 셸을 뺀 일에서도 실행된다. `disableAllHooks`로 막아야 한다.

## 실제로 통한 옵션 객체

`t12_final.mjs`의 `policy()`로 끝까지 검증했다(`12_final_closed`, `12_final_open`).

```js
const common = {
  model: 'claude-haiku-5-5',            // 꼭 준다. 생략하면 claude-opus-5-5가 쓰였다
  effort: 'medium',                     // low | medium | high | xhigh | max (이 조합과는 따로 시험)
  cwd, env,                             // env는 8절
  permissionMode: 'acceptEdits',
  systemPrompt: { type: 'preset', preset: 'claude_code', append: 역할지시문 },  // 따로 시험
  settingSources: ['project'],
  strictMcpConfig: true, mcpServers: {},
  settings: { disableAllHooks: true }, settingsDelivery: 'initialize',
  additionalDirectories: 열어준_밖_폴더들,
};
// (가) 도메인을 열지 않은 일
const closed = { ...common,
  tools: ['Task','TaskStop','Bash','PowerShell','Read','Write','Edit','Glob','Grep'],
  disallowedTools: ['WebFetch','WebSearch'],
  allowedTools: ['Bash','PowerShell'] };
// (나) 도메인을 연 일
const open = { ...common,
  tools: ['Task','Read','Write','Edit','Glob','Grep','WebFetch'],
  disallowedTools: ['Bash','PowerShell','Monitor','WebSearch'] };
// 둘 다: 훅은 WebFetch를 도메인으로 allow/deny, 셸과 WebSearch는 deny, 나머지는 {} 반환.
// canUseTool은 { behavior: 'deny', message } 또는 { behavior: 'allow' }.
```

## 1. 최소 흐름과 실행 파일

- `query({ prompt, options })`를 `for await`로 돌면 `system/init`, `rate_limit_event`, `assistant`, `user`(도구 결과), `result` 순으로 온다. 짧은 답은 2.4초 걸렸다.
- 기본 실행 파일은 `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`(2.1.351)다. 하루가 설치한 `C:\Users\yeong\.local\bin\claude.exe`가 아니다.
- `pathToClaudeCodeExecutable`로 바꿀 수 있다. 설치본(2.1.346)을 줬을 때도 답이 왔다.
- 버전은 init의 `claude_code_version`이나 `claude.exe --version`으로 확인한다.
- `spawnClaudeCodeProcess`로 직접 띄우면 pid, stderr, 종료 코드를 얻는다. 대부분의 시험을 이렇게 했다.

## 2. 옵션

| 옵션 | 결과 |
|---|---|
| `model` 생략 | `claude-opus-5-5`가 쓰였다 |
| `effort` | 다섯 단계 모두 `--effort=값`으로 들어가고, 훅 입력의 `effort.level`도 같은 값이었다 |
| `effort`에 틀린 값 | 실패하지 않는다. stderr 경고만 나오고 medium으로 돌았다 |
| `thinking` | adaptive, disabled는 `--thinking=`, enabled는 `--max-thinking-tokens=`가 된다. 단계를 고를 때는 `effort`를 쓴다 |
| `systemPrompt` preset + append | 덧붙인 역할 단어를 모델이 답했다 |
| `settingSources: ['project']` | CLAUDE.md를 읽었다. 설치된 플러그인은 없었다 |
| `settingSources: []` | CLAUDE.md도 읽지 않았다 |
| `settingSources`와 MCP 옵션 모두 생략 | 일꾼 홈의 플러그인 MCP 서버가 여럿 붙었다 |
| `strictMcpConfig: false` | 프로젝트 `.mcp.json`의 서버가 붙었다. true면 `mcp_servers: []`였다 |

init의 `plugins`에는 내장 플러그인 7개(`cc-plugin-*@builtin`)가 늘 나온다. "플러그인 없음"을 검사하려면 `path: "builtin"`을 빼고 센다.

기본 도구 목록(27개): Task, Bash, CronCreate, CronDelete, CronList, Edit, EnterWorktree, ExitWorktree, Glob, Grep, ListAgents, McpTaskCheck, Monitor, NotebookEdit, PowerShell, PushNotification, Read, RemoteTrigger, ReportFindings, ScheduleWakeup, SendMessage, Skill, TaskStop, ToolSearch, WebSearch, Workflow, Write. `canUseTool`을 주면 AskUserQuestion, EnterPlanMode 등이 더 붙는다. RemoteTrigger나 Cron까지 들어 있으므로 `tools`로 필요한 것만 고르는 편이 낫다.

이름이 갈리는 점: init과 `tools`에서는 `Task`, 이벤트와 훅의 `tool_name`에서는 `Agent`다.

## 3. 권한 규칙

### (가) 닫힌 일

| 시험 | Bash | PowerShell | 안 쓰기 | 밖 쓰기 | 밖 읽기 | WebSearch |
|---|---|---|---|---|---|---|
| 대조군(콜백이 허용) | 됨 | 됨 | 아래 참고 | 됨 | 됨 | 됨 |
| allowedTools 셸 + 콜백 거절 | 됨 | 됨 | 아래 참고 | 거절 | 거절 | 거절 |
| allowedTools 없음 + 콜백 거절 | **거절** | 됨 | 됨 | 거절 | 거절 | 거절 |
| 콜백 없음 | 됨 | 됨 | 됨 | 거절 | 거절 | 거절 |
| 권장 조합, 서브에이전트 경유 | 됨 | 됨 | 됨 | 거절 | 미시험 | 거절 |

- 거절 문구는 모델에 도구 오류로 전달되고 일은 계속된다. 콜백의 문구는 그대로 가고, 훅의 문구 앞에는 `PreToolUse:Write hook error: `가 붙는다.
- 셸은 `allowedTools`에 넣어야 한다. 넣지 않으면 acceptEdits에서도 `node -e` 같은 명령이 콜백으로 온다.
- **폴더 밖 읽기도 콜백으로 온다.** 전부 거절하면 일꾼이 참고 파일을 읽지 못한다. 이번 작업에서 저장소 파일 읽기가 거절된 것도 같은 모양이다. 읽기를 따로 허용할지 정해야 한다.
- 폴더 밖 수정 거절은 파일 도구에만 걸린다. Bash의 `node -e`로는 밖 폴더에 파일이 써졌다(`11_shell_outside`).
- 안 쓰기 칸의 "아래 참고": 모델이 경로에서 `_vc_m9_probe`를 빠뜨려 실제로는 밖 쓰기가 됐다. 프롬프트에 상대 이름만 준 탓이다. 안 쓰기는 다른 행에서 확인했다.

### (나) 도메인을 연 일

- init 도구 목록은 `Task, Edit, Glob, Grep, Read, Write`, MCP는 `[]`다. `tools`에 WebFetch를 넣어도 이 목록에는 나오지 않는다.
- 본체가 WebFetch를 부르면 `No such tool available ... use the Agent tool with subagent_type: "web-fetch"`가 온다. `general-purpose`와 `web-fetch` 서브에이전트에서는 된다.
- 서브에이전트에서 Bash와 PowerShell을 부르면 `disabled for this session, in subagents as well as here`로 막혔다. 대조군에서는 같은 지시로 둘 다 실행됐다.
- `example.com`은 되고 `www.iana.org`와 `docs.python.org`는 훅이 거절했다.
- Monitor는 목록에서 빠졌고, 서브에이전트가 호출을 시도하지 않아 호출 거절 자체는 보지 못했다.
- 허용한 도메인이 다른 도메인으로 넘기면(youtu.be → www.youtube.com) 따라가지 않고 `REDIRECT DETECTED`를 돌려준다. 새 주소는 다시 불러야 하므로 훅에 걸린다.

### 콜백과 훅 비교

| 상황 | canUseTool | PreToolUse 훅 |
|---|---|---|
| `allowedTools`에 이름만 적은 도구 | 안 불림(SDK가 경고도 냄) | 불림 |
| `settings` 옵션의 allow 규칙 | 안 불림. WebSearch와 밖 쓰기가 그대로 실행됨 | 불림. 거절이 규칙을 이김 |
| 내장 허용 사이트 `docs.python.org` | **안 불림. 거절 콜백인데도 가져옴** | 불림. 거절됨 |
| 서브에이전트의 호출 | 불림(`agentID` 있음) | 불림(`agent_type` 있음) |
| 작업 폴더 안의 `.claude/settings.json`, `.mcp.json` 쓰기 | 불림(`safetyCheck`) | 이 경우는 미시험 |
| 목록에 없는 도구 | 안 불림(그 전에 오류) | 안 불림 |

- 훅이 `permissionDecision: 'ask'`를 주면 allow 규칙이 있어도 콜백으로 넘어온다.
- 프로젝트 `.claude/settings.json`의 allow 규칙은 신뢰하지 않은 폴더라서 무시됐다(stderr에 안내). 신뢰한 폴더에서는 시험하지 않았다. 일꾼 홈의 `.claude.json`에 신뢰 표시가 있으면 달라질 수 있다.
- 같은 파일의 **훅은 신뢰하지 않은 폴더에서도 실행됐다**(`04_projhook_project`). 도구가 Read와 Glob뿐인 일에서도 명령이 돌았다. `settings: { disableAllHooks: true }`를 주면 프로젝트 훅은 멈추고 SDK에 넘긴 훅은 계속 불렸다.

## 4. 승인 요청

```json
{"tool":"Write",
 "input":{"file_path":"D:\\...\\claude_outside\\03a_cb.txt","content":"1"},
 "ctx":{"suggestions":[{"type":"addDirectories","directories":["D:\\...\\claude_outside"],"destination":"session"}],
  "decisionReason":"Path is outside allowed working directories","decisionReasonType":"workingDir",
  "displayName":"Write","description":"D:\\...\\03a_cb.txt",
  "toolUseID":"toolu_01WT...","requestId":"1123219a-..."}}
```

- 이번에 받은 요청에는 `blockedPath`가 한 번도 없었다. 경로는 `input.file_path`에서 읽는다.
- 웹 요청의 suggestions는 `addRules`(`WebFetch`, `domain:www.iana.org`)이고 서브에이전트면 `agentID`가 붙는다. `signal`도 함께 온다(기록에서는 뺐다).
- 110초 뒤에 허용해도 기다렸고 파일이 생겼다. 훅 안에서 100초를 기다려도 됐다(timeout 지정 여부와 무관). 더 긴 시간은 시험하지 않았다.
- `{ behavior: 'allow' }`만 줘도 밖에 써진다. `updatedInput`은 없어도 된다.
- `additionalDirectories`로 연 폴더는 콜백 없이 써진다.
- 거절에 `interrupt: true`를 주면 턴이 `error_during_execution`으로 끝난다. 일을 계속시키려면 넣지 않는다.
- 콜백이 예외를 던지면 거절로 처리되고 일은 계속된다.

## 5. 이어 가기(resume)

- 새 프로세스에서 `resume: 세션ID`로 이어졌고 세션 ID는 그대로였다. 다른 cwd에서도 됐다.
- `sessionId`에 UUID를 주면 첫 턴의 ID를 우리가 정할 수 있다.
- **권한 옵션은 이어지지 않는다.** 생략하고 resume하니 `permissionMode`가 `default`가 되고 빠졌던 Bash가 돌아왔다(도구 4개 → 27개). 매 턴 다시 줘야 한다.
- **systemPrompt는 첫 턴의 것이 저장돼 재사용된다.** 역할 단어를 KIWI42에서 MANGO99로 바꿔 resume해도 KIWI42로 답했고, 생략해도 KIWI42였다.
- `extraArgs: { 'system-prompt-snapshot': 'off' }`를 첫 턴과 resume에 모두 주니 MANGO99로 바뀌었다. 도움말에 따르면 대화가 압축되면 저장본이 풀리므로, 매 턴 같은 systemPrompt를 주는 것이 안전하다.
- 없는 세션은 init 없이 `error_during_execution`, `errors: ["No conversation found with session ID: ..."]`로 온다.

## 6. 중단

60초짜리 node 프로세스를 셸로 돌리는 중에 멈췄다.

| 방법 | 반복이 끝난 시간 | claude | 셸의 자식 | 끝나는 모양 |
|---|---|---|---|---|
| `abortController.abort()` | 약 7초 | 사라짐 | **남음** | 예외, result 없음 |
| `q.interrupt()` | 0.6~0.8초 | 사라짐 | 사라짐 | result(`error_during_execution`, `aborted_tools`) 뒤 예외 |
| `q.close()` | 2초 | 몇 초 뒤 사라짐 | **남음** | 예외도 result도 없음 |
| `taskkill /PID <claude> /T /F` | 0.3초 | 사라짐 | 사라짐 | 예외, result 없음 |
| claude만 강제 종료 | 즉시 | 사라짐 | **남음** | 예외, result 없음 |

- abort와 interrupt는 Bash와 PowerShell 모두 같은 결과였고, 나머지는 Bash로만 봤다.
- 일곱 경우 모두 같은 세션 ID로 resume이 됐다.
- claude가 먼저 죽으면 부모 관계가 끊겨 `/T`로 자식을 찾을 수 없다. 트리 정리는 claude가 살아 있을 때 해야 한다.
- 문자열 프롬프트에서는 첫 result 뒤에 `interrupt()`와 `stopTask()`가 `Query closed before response received`로 실패한다. 입력을 열어 둔 스트림 방식에서는 요청이 받아들여졌다.
- 턴이 끝난 뒤의 `interrupt()`는 백그라운드 셸을 바로 죽이지 않았다. `stopTask(task_id)`는 2초 안에 죽였다.

권장 순서: `interrupt()` → 몇 초 안에 result가 없거나 백그라운드 작업이 남았으면 `taskkill /T /F` → 반복 종료 확인. `abort()`를 먼저 부르지 않는다.

## 7. 도는 중 지시 넣기

입력을 async iterable로 주고 첫 도구가 도는 동안 메시지를 하나 더 넣었다.

| `priority` | 도는 턴에 반영 | result 수 |
|---|---|---|
| 없음, `next`, `q.streamInput()` | 됨. 다음 도구 결과 뒤에 반영 | 1 |
| `now` | 도는 도구가 끝난 뒤 턴을 끊고 새 턴으로 이어 감 | 2 (첫 번째는 `aborted_tools`, 본문 빈 문자열) |
| `later` | 안 됨. 턴이 끝난 뒤 새 턴으로 처리 | 2 |

메시지 모양은 `{ type:'user', message:{ role:'user', content }, parent_tool_use_id:null, priority:'next' }`다. iterable을 끝내야 프로세스가 끝난다. 시험에서는 마지막 result 8초 뒤에 닫았다.

## 8. 결과, 실패, 고친 파일, 환경 변수

### result 필드

`subtype, is_error, result, errors, session_id, num_turns, terminal_reason, stop_reason, duration_ms, total_cost_usd, usage, modelUsage, permission_denials, subagent_stats, api_error_status, result_index, origin` 등이 온다. 최종 답변은 `result`다.

```json
{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"OK",
 "terminal_reason":"completed","session_id":"ca64e163-...","permission_denials":[],"result_index":0}
```

### 실패의 모양

| 상황 | subtype | 구별할 값 |
|---|---|---|
| 없는 모델 | **`success`** | `is_error: true`, `api_error_status: 404`, assistant의 `error: "model_not_found"` |
| 빈 CLAUDE_CONFIG_DIR | **`success`** | `is_error: true`, `api_error: "no_credential"`, `error: "authentication_failed"`, 본문 `Not logged in · Please run /login` |
| 틀린 ANTHROPIC_API_KEY | **`success`** | `is_error: true`, 401, `Invalid API key · Fix external API key` |
| maxTurns 초과 | `error_max_turns` | `result` 없음, `errors`에 문구 |
| 없는 cwd | result 없음 | ReferenceError. 문구가 libc 문제라고 잘못 안내한다 |

- 성공 판정은 `subtype`이 아니라 `is_error`로 해야 한다.
- 오류 result를 준 다음 반복자가 예외를 또 던진다. result를 먼저 저장하고, 이미 받았으면 예외를 실패로 두 번 세지 않는다.
- cwd가 있는지는 띄우기 전에 우리가 확인하는 편이 낫다.

### 고친 파일 목록

- `user` 메시지의 `tool_use_result`나 PostToolUse 훅의 `tool_response`에 `filePath`, `structuredPatch`, `originalFile`이 온다. 새 파일은 `type: "create"`다.
- 셸로 고친 파일은 stdout과 stderr만 있고 경로가 없다. 빠짐없이 얻으려면 git 상태 비교 같은 별도 방법이 필요하다.

### 환경 변수

이 세션의 환경(Paseo가 띄운 Claude Code)을 물려준 경우와 뺀 경우를 비교했다.

- 그대로 물려줘도 실행, 세션 저장, resume은 모두 됐다. `CLAUDECODE` 때문에 거부되지도 않았다. 세션 ID, 메시징 소켓, SDK 버전은 자식이 새 값으로 덮어썼다.
- 남는 영향은 네 가지다.
  - `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`: `session_state_changed` 이벤트가 더 온다.
  - `CLAUDE_CODE_ENTRYPOINT`: `sdk-ts` 대신 부모 값이 남는다.
  - `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`: 그대로 전달된다.
  - `PASEO_*`: 일꾼의 셸까지 전달된다.
- `ANTHROPIC_API_KEY`는 로그인보다 먼저 쓰여 일이 실패했다. 반드시 뺀다.
- 권장: `CLAUDECODE`, `CLAUDE_*`, `AI_AGENT`, `ANTHROPIC_*`, `PASEO_*`를 모두 뺀 뒤 `CLAUDE_CONFIG_DIR`과 `ENABLE_CLAUDEAI_MCP_SERVERS=false`를 넣는다. 거의 모든 시험을 이 상태로 돌렸다.

## 9. 백그라운드 작업을 남긴 채 턴이 끝날 때

- 첫 result는 바로 온다(2~3초, "STARTED"). 프로세스는 끝나지 않고 작업을 기다린다.
- 작업이 끝나면 모델이 다시 불려 **두 번째 result**가 온다. `origin: {"kind":"task-notification",...}`이 붙고 그 뒤 프로세스가 끝난다. 20초와 90초 셸, 20초 서브에이전트 모두 그랬다.
- 문자열 프롬프트든 스트림이든 같았다. 첫 result 뒤에 서브에이전트가 폴더 밖 쓰기를 물었을 때도 콜백이 불렸다.
- `for await`를 끝까지 돌면 `result`가 두 번째 것으로 덮인다. 시험에서 두 번째 답은 "백그라운드 작업이 끝났다"는 짧은 말이었다. `origin`이 없는 result를 본 답변으로 두고 뒤의 것은 따로 보관하는 방식이 필요하다.
- 남은 작업은 `background_tasks_changed`의 `tasks`로 알 수 있다.
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`을 주면 `run_in_background`가 사라진다. 다만 모델이 셸의 `&`로 떼어 실행했고, 그 프로세스는 claude가 끝난 뒤에도 살아 있었다.

## 10. 경로와 동시 실행

- `work/한글 폴더 시험`에서 일꾼 둘을 동시에 돌렸다. Write, Bash, PowerShell 모두 한글 이름과 내용이 깨지지 않았고 세션 ID도 서로 달랐다.
- 세션 폴더 이름은 영문과 숫자가 아닌 글자를 모두 `-`로 바꾼다. 글자 수가 같은 한글 폴더끼리는 같은 세션 폴더를 쓸 수 있다. 세션 파일은 ID로 나뉜다.

## 구현할 때 조심할 점

1. 매 턴 권한 옵션 전체를 다시 준다. 빠뜨리면 셸이 되살아난다.
2. 웹 도메인 판정은 훅에 둔다. 콜백에만 두면 내장 허용 사이트가 샌다.
3. 도메인을 연 일에는 `disableAllHooks`를 준다. 이미 있는 프로젝트 훅이 셸 명령을 돌릴 수 있다.
4. 역할 지시문에 "웹 페이지는 web-fetch 에이전트로 읽는다"고 적는다. 본체가 WebFetch를 부르면 실패한다.
5. `model`을 늘 준다. `effort`는 우리가 먼저 검사한다.
6. `settings`를 쓰면 `settingsDelivery: 'initialize'`도 준다. 없으면 명령줄에 노출되고 폐기 예정 경고가 난다. claude 2.1.327 이상이 필요하다.
7. 중단과 도는 중 지시가 필요하므로 입력은 문자열보다 async iterable이 맞다. 대신 언제 닫을지 우리가 정해야 한다.
8. 콜백에서 "전부 허용"을 쓰지 않는다. 대조군에서 모델이 경로를 잘못 적어 엉뚱한 폴더에 파일이 생겼다.

## 확인 못 한 것

- 지금 코드와 M4 실측과의 비교(파일 읽기 거절).
- Claude 데스크톱 앱이 직접 부모일 때의 환경 변수. Paseo가 띄운 Claude Code 아래에서만 쟀다.
- `ANTHROPIC_BASE_URL` 등 다른 `ANTHROPIC_*`와 Bedrock, Vertex 계열 변수.
- 110초보다 긴 승인 대기, 사용량 한도에 걸렸을 때와 로그인 만료 때의 모양.
- 신뢰한 폴더에서 프로젝트 allow 규칙이 적용되는지.
- 서로 다른 계정이나 많은 수의 일꾼을 동시에 돌리는 경우.

## 남긴 것과 정리한 것

- 스크립트: `lib.mjs`, `sleeper.mjs`, `t01`~`t12`. `node t12_final.mjs final`처럼 이름 일부로 골라 돌릴 수 있다(t01과 t05 제외).
- 시험용 밖 폴더 `claude_outside`에 파일 10개가 남아 있다.
- 일꾼 홈의 `projects/` 아래에 시험 세션 기록이 남아 있다. 설정 파일은 직접 고치지 않았다.
- **지정 범위 밖에 파일이 하나 생겼다가 지웠다.** 대조군의 전부 허용 콜백 때문에 `D:\haru\claude_code_project\claude\work\03a_control\in.txt`가 만들어졌다. 만든 시각과 내용으로 시험이 만든 것임을 확인하고 그 파일과 빈 폴더만 지웠다. 그 뒤 콜백의 허용 범위를 시험용 폴더로 좁혔다.
- 시험이 띄운 프로세스는 남지 않았다.
