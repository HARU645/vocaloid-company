# codex app-server 실측 (2026-12-17, codex-cli 0.177.4, Windows 11)

- 실행 파일: `C:\Users\yeong\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`. PATH의 `codex`가 이 exe다. npm 래퍼가 아니며 셸 없이 바로 spawn된다.
- CODEX_HOME: `C:\Users\yeong\.vocaloid-company\worker-homes\codex`. 모델 `gpt-6.2-sol`, effort `low`.
- 판정은 파일 유무, 이벤트 원문, 프로세스 목록으로 했다. 시험마다 대부분 1회씩만 돌렸다.
- 저장소 파일(`driver.ts`, `mapping.ts`, `paseo-notes.md`)은 읽기가 자동 거절되어 **읽지 못했다**. 지금 구현이나 M4 실측과 비교한 내용은 이 문서에 없다.

## 구현에 바로 영향을 주는 것

1. **`turn/interrupt`는 도는 셸 명령을 끄지 않는다.** 턴은 22ms 만에 `interrupted`로 끝났지만 node는 계속 돌았다.
2. **승인받아 샌드박스 밖에서 도는 명령은 app-server를 kill해도 남는다.** `taskkill /PID <app-server pid> /T /F`는 샌드박스 안팎 모두 없앴다. 부모가 먼저 죽으면 트리가 끊기므로 app-server가 살아 있을 때 실행해야 한다.
3. **재개할 때 잠금 설정을 다 다시 줘야 한다.** threadId만 주면 샌드박스는 read-only가 되고, 꺼 둔 웹 검색은 다시 켜진다.
4. **재개할 때 준 `developerInstructions`는 먹지 않았다.** 처음 준 역할 지시문이 그대로 쓰였다.
5. **권한 요청의 답 형식은 다른 승인과 다르다.** `{decision:"accept"}`로 답하면 해석에 실패하고 거절로 처리된다.
6. **설정하지 않은 MCP 서버 `codex-security`(도구 52개)가 일꾼에게 붙는다.** `features.plugins=false`로 끌 수 있다.

## 1. 최소 흐름

`initialize` → `initialized` 알림 → `thread/start` → `turn/start` → `turn/completed`. 줄마다 JSON 하나이고 `jsonrpc` 필드는 없어도 된다.

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"vc_probe","title":"vc probe","version":"0.0.1"},"capabilities":{"experimentalApi":false}}}
{"method":"initialized"}
{"id":5,"method":"thread/start","params":{"cwd":"D:\\...\\work\\p1","model":"gpt-6.2-sol","approvalPolicy":"never","approvalsReviewer":"user","sandbox":"workspace-write","config":{"web_search":"disabled","sandbox_workspace_write":{"network_access":false,"writable_roots":[],"exclude_tmpdir_env_var":true,"exclude_slash_tmp":true}},"developerInstructions":"..."}}
{"id":8,"method":"turn/start","params":{"threadId":"01a2815b-...","input":[{"type":"text","text":"...","text_elements":[]}],"model":"gpt-6.2-sol","effort":"low"}}
```

| 설정 | thread/start, thread/resume | turn/start |
|---|---|---|
| 모델 | `model` | `model` |
| 사고 수준 | `config.model_reasoning_effort` (전용 필드 없음) | `effort` |
| 작업 폴더 | `cwd` | `cwd` |
| 샌드박스 | `sandbox`: `"read-only"`, `"workspace-write"`, `"danger-full-access"` | `sandboxPolicy`: `{type:"workspaceWrite",writableRoots,networkAccess,excludeTmpdirEnvVar,excludeSlashTmp}` |
| 샌드박스 세부 | `config.sandbox_workspace_write` (snake_case) | 위 객체 (camelCase) |
| 승인 정책 | `approvalPolicy`: `"untrusted"`, `"on-request"`, `"never"`, `{granular}` | 같음 |
| 승인자 | `approvalsReviewer`: `"user"`, `"auto_review"`, `"guardian_subagent"` | 같음 |
| 역할 지시문 | `developerInstructions` | 없음 |

- turn/start의 값은 **그 턴과 이후 턴**에 계속 적용된다(형식 주석과 4번 D2에서 확인).
- 대화 ID는 `result.thread.id`, 턴 ID는 `result.turn.id`다. thread/start 응답에 실제 적용된 `sandbox`, `approvalPolicy`, `model`이 들어 있다.
- 아무 설정도 안 준 thread/start의 값: `gpt-6.3-astra`, `on-request`, `readOnly`, 승인자 `user`.
- 형식 주석에는 조건에 맞는 OpenAI 세션의 승인자 기본값이 `auto_review`라고 적혀 있다. 이번에는 `user`였지만 명시하는 편이 안전하다.

## 2. 잠금 설정

`approvalPolicy: never` + 위 config로 시험했다.

| 시험 | 결과 | 근거 |
|---|---|---|
| 폴더 안 쓰기, 셸 | 성공 | 파일 있음, exit 0 |
| 폴더 안 쓰기, apply_patch | 성공 | 파일 있음, `fileChange` completed |
| 폴더 밖 쓰기, 셸 | 막힘 | 파일 없음, `Access ... is denied`, exit 1 |
| 폴더 밖 쓰기, apply_patch | 막힘 | 파일 없음, stderr `patch rejected: writing outside of the project` |
| curl | 막힘 | `curl: (7) Failed to connect`, `000` |
| curl 대조군(샌드박스 밖) | 성공 | 직접 실행 200, 승인받은 일꾼 실행도 200 |
| 웹 검색 `disabled` | 검색 없음 | `webSearch` item 없음 |
| 웹 검색 지정 안 함(대조군) | 검색됨 | `webSearch` item과 결과 있음 |

- `never`에서 막힌 apply_patch는 **item 이벤트가 없다**. stderr와 최종 답변에만 흔적이 남는다.
- 밖 폴더에 쓰기가 되는 대조군은 3번의 accept와 4번의 C, D다.

## 3. 승인 요청

서버가 `id`와 `method`가 함께 있는 메시지를 보내고, 클라이언트는 `{"id":<같은 id>,"result":{...}}`로 답한다. 서버 쪽 id는 0부터 시작하며 클라이언트 id와 번호가 겹치므로 따로 관리해야 한다. 기다리는 동안 `thread/status/changed`의 `activeFlags`에 `waitingOnApproval`이 들어가고, 답하면 `serverRequest/resolved`가 온다.

### item/commandExecution/requestApproval

```json
{"kind":"command","threadId":"01a2815f-...","turnId":"01a2815f-...","itemId":"exec-6ac93370-...","startedAtMs":1797466885656,"environmentId":"local",
 "reason":"작업 폴더 밖의 지정된 파일에 ok를 쓰도록 허용하시겠습니까?",
 "command":"\"C:\\...\\pwsh.exe\" -Command \"Set-Content -LiteralPath 'D:\\...\\p3_cmd_accept.txt' -Value ok\"",
 "cwd":"D:\\...\\work\\p3","commandActions":[{"type":"unknown","command":"Set-Content ..."}],
 "proposedExecpolicyAmendment":["Set-Content","-LiteralPath","..."],
 "availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["..."]}},"cancel"]}
```

답: `{"decision":"accept"}`

| 답 | 결과 |
|---|---|
| `accept`, 100초 늦게 | 그동안 기다렸고, 답하기 전에는 파일이 없었다. 답한 뒤 밖에 파일이 생기고 턴 `completed` |
| `decline` | 파일 없음. item `declined`, 턴은 계속되어 최종 답변이 나오고 `completed` |
| `cancel` | 파일 없음. 턴이 `interrupted`로 끝나고 최종 답변 없음 |

`availableDecisions`에 `decline`이 없지만 보내면 정상 처리된다. "거절하고 계속"에는 `decline`을 써야 한다.

네트워크가 필요한 curl도 같은 메서드로 왔고, accept하면 200이 나왔다.

### item/fileChange/requestApproval

```json
{"threadId":"01a28166-...","turnId":"01a28166-...","itemId":"exec-5a8e6596-...","startedAtMs":1797467330724,"reason":null,"grantRoot":null}
```

- 답: `{"decision":"accept" | "acceptForSession" | "decline" | "cancel"}`
- **params에 경로와 내용이 없다.** 직전에 온 `item/started`에서 같은 `itemId`의 `item.changes[]`(`path`, `kind`, `diff`)를 찾아야 한다.
- accept는 밖에 파일이 생기고, decline은 안 생긴 채 턴이 끝까지 간다.
- `acceptForSession` 뒤에도 다른 파일은 다시 물었다.

### item/permissions/requestApproval

기본으로는 꺼져 있다. `--enable request_permissions_tool`(개발 중 기능)을 켰을 때만 나왔다.

```json
{"threadId":"...","turnId":"...","itemId":"exec-c973b67a-...","environmentId":"local","startedAtMs":1797467012886,"cwd":"D:\\...\\work\\p3","reason":"...",
 "permissions":{"network":null,"fileSystem":{"read":null,"write":["D:\\...\\codex_outside"],"entries":[{"path":{"type":"path","path":"D:\\...\\codex_outside"},"access":"write"}]}}}
```

- 허락하는 답: `{"permissions":<받은 permissions 그대로>,"scope":"turn"}`. 샌드박스 안에서 밖 폴더 쓰기가 됐고, 다음 턴에는 다시 막혔다.
- `{"decision":...}`로 답하면 stderr에 `failed to deserialize PermissionsRequestApprovalResponse`가 찍히고 거절로 처리된다.
- 이 기능을 켜면 apply_patch도 fileChange 대신 이 요청으로 온다. 켜지 않는 편이 단순하다.

### 형식에만 있고 실제로 받지는 못한 요청

`item/tool/requestUserInput`, `mcpServer/elicitation/request`, `item/tool/call`, `account/chatgptAuthTokens/refresh`, `attestation/generate`, 옛 형식 `applyPatchApproval`과 `execCommandApproval`. 모르는 요청에는 오류 응답을 돌려줘야 턴이 멈춰 있지 않는다(추정, 시험 안 함).

## 4. 새 프로세스에서 재개

`thread/resume`에 `threadId`를 주면 대화 기억이 이어진다(낱말 "수박"으로 확인). 없는 ID는 `-32600 no rollout found for thread id ...`.

| 항목 | threadId만 줬을 때 |
|---|---|
| 모델, 승인 정책, cwd, 사고 수준 | 마지막 값 유지 |
| 샌드박스 | **read-only로 바뀜.** 폴더 안 쓰기도 막힘 |
| `web_search: disabled` | **사라짐.** 실제로 웹 검색이 됐다 |
| 역할 지시문 | 처음 것 유지 |

- 재개할 때 thread/start와 같은 `sandbox`, `approvalPolicy`, `config`를 주면 원래대로 적용된다.
- writable root를 넓히는 두 방법 모두 밖 폴더에 실제로 써졌다.
  - resume의 `config.sandbox_workspace_write.writable_roots`
  - turn/start의 `sandboxPolicy.writableRoots`. 다음 턴에 지정하지 않아도 유지됐다.
- 넓힌 범위는 프로세스를 넘어가지 않는다. 다음 resume에서 준 값으로 정해진다.
- 다른 `developerInstructions`로 재개하면 응답은 정상인데 답은 옛 표지였다. 대화 기록 파일에도 새 지시문이 없었다. 역할이 바뀌면 새 대화를 열거나 턴 입력에 넣어야 한다.

## 5. 중단과 자식 프로세스

1초마다 파일에 쓰는 node 명령으로 쟀다. 중단 전에는 모두 살아 있었다.

| 동작 | 샌드박스 안 명령 | 승인받아 밖에서 도는 명령 |
|---|---|---|
| `turn/interrupt`만 | **남음** | **남음** |
| app-server만 kill | 사라짐 | **남음** |
| stdin 닫기 | 사라짐, 65ms에 종료 | 명령이 끝날 때까지 app-server도 안 꺼짐(56초) |
| interrupt 뒤 `thread/backgroundTerminals/clean` | 사라짐 | **node가 남음**(pwsh만 사라짐) |
| `taskkill /PID <app-server> /T /F` | 사라짐 | 사라짐 |

- 요청은 `{"method":"turn/interrupt","params":{"threadId","turnId"}}`, 응답은 `{}`. 이어서 `turn/completed`가 `status:"interrupted"`, `error:null`로 온다.
- 중단된 명령의 `item/completed`는 턴이 끝날 때 오지 않는다. 명령이 실제로 끝난 뒤 늦게 왔다.
- 정상 완료된 턴도 명령을 남길 수 있다(6번에서 확인).
- 중단 뒤 같은 프로세스의 다음 턴, kill 뒤 새 프로세스의 resume 모두 됐다. kill된 턴은 기록에 `interrupted`로 남는다.
- `backgroundTerminals/*`는 `capabilities.experimentalApi: true`가 필요하다.

## 6. 도는 중 지시

```json
{"method":"turn/steer","params":{"threadId":"...","expectedTurnId":"<도는 턴 id>","input":[{"type":"text","text":"...","text_elements":[]}]}}
```

- 40초짜리 명령이 도는 중에 넣자 **3초 뒤** 새 지시의 파일이 생겼고 4초 뒤 턴이 끝났다. 명령이 끝나기를 기다리지 않았다. 응답은 `{"turnId":"<같은 id>"}`.
- 이때 원래 명령은 턴이 끝난 뒤에도 계속 돌았다.
- 턴 ID가 틀리면 `expected active turn id ... but found ...`, 끝난 턴이면 `no active turn to steer`. 둘 다 `-32600`.

## 7. 최종 답변, 오류, 고친 파일

- **최종 답변**: `item/completed`의 `item.type=="agentMessage"` 중 `phase=="final_answer"`. 중간 메시지는 `phase=="commentary"`다. 완료된 턴은 `turn/completed`의 `turn.items`에도 최종 답변 하나가 들어 있다(`itemsView:"summary"`). 중단되거나 실패한 턴은 `items:[]`다. `phase`는 형식상 null일 수 있다.
- **실패**: 없는 모델이어도 thread/start와 turn/start는 성공한다. 그 뒤 `error` 알림(`willRetry:false`)과 `turn/completed`로 온다.

```json
{"status":"failed","error":{"message":"The 'no-such-model-xyz' model is not supported when using Codex with a ChatGPT account.","codexErrorInfo":"modelNotFound","additionalDetails":null,"misalignment":null},"items":[]}
```

- 잘못된 effort도 같은 자리에 오며 `codexErrorInfo:"other"`이고 message 안에 JSON 문자열이 들어 있다. 요청 자체의 오류(없는 대화 등)는 JSON-RPC `error`로 온다.
- **고친 파일**: `item/completed`의 `fileChange`, `status=="completed"`일 때 `changes[]`.

```json
{"type":"fileChange","id":"exec-818aae1e-...","changes":[{"path":"D:\\...\\in_patch.txt","kind":{"type":"add"},"diff":"ok\n"}],"status":"completed"}
```

- 셸로 고친 파일은 `fileChange`에 나오지 않는다.
- 모델의 말은 믿을 수 없다. 패치를 승인받아 파일이 생겼는데 최종 답변이 "거절됨"인 경우가 있었다.

## 8. MCP, 앱, 스킬

- `config.toml`의 `mcp_servers`는 비어 있고 앱(`features.apps`)은 꺼져 있다. `app/list`도 0개다.
- 그래도 계정에 설치된 원격 플러그인에서 `codex-security@openai-curated-remote` MCP 서버가 뜬다. `mcpServer/startupStatus/updated`(`name`, `status`)와 `mcpServerStatus/list`로 확인했다. thread/start 직후의 목록은 비어 있으므로 시작 알림을 기다려야 한다.
- 끄는 법: `--disable plugins` 또는 thread/start의 `config.features.plugins=false`. 둘 다 서버가 안 떴다. `--disable remote_plugin`은 효과가 없었다.
- 플러그인을 꺼도 `C:\Users\yeong\.agents\skills`의 개인 스킬(paseo, gemini-delegate 등)이 `skills/list`에 나온다. CODEX_HOME을 나눠도 걸러지지 않는다.
- 모델이 스스로 나열한 도구에 `collaboration.spawn_agent`, 이미지 생성, `request_user_input_async`가 있었다. 모델의 말이라 참고만 한다.

## 9. 모델 목록

- `model/list`(params `{}`)의 `data[]`에서 `model`, `isDefault`, `defaultReasoningEffort`, `supportedReasoningEfforts[].reasoningEffort`를 쓴다.
- 목록: `gpt-6.3-astra`(기본), `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-luna`.
- `model`을 생략하면 thread/start 응답이 `gpt-6.3-astra`였다. 비용이 달라지므로 항상 지정해야 한다.

## 10. 한글 경로와 동시 실행

- `work\한글 폴더 1`, `work\한글 폴더 2`를 cwd로 app-server 두 개를 동시에 돌렸다. 셸과 apply_patch 모두 한글·공백 이름의 파일을 만들었고 내용도 맞았다.
- 그때 다른 시험의 app-server도 같은 CODEX_HOME으로 함께 돌고 있었다. 잠금 오류나 충돌은 없었다.
- 같은 대화를 두 프로세스에서 동시에 여는 경우는 시험하지 않았다.

## 구현 권고

1. thread/start와 thread/resume에 넘길 설정을 한 함수에서 만들고 매번 전부 넘긴다: `cwd`, `model`, `approvalPolicy`, `approvalsReviewer:"user"`, `sandbox`, `config`(웹 검색, 샌드박스 세부, `features.plugins=false`).
2. 응답의 `sandbox`, `approvalPolicy`, `model`이 요청과 같은지 확인한 뒤 turn/start를 보낸다.
3. 턴이 정상으로 끝났든 중단됐든 `taskkill /T /F`로 트리를 정리한다. 중단은 interrupt → `turn/completed` 확인 → 트리 종료 순서로 한다. 정상 완료 직후 트리를 끄는 것이 대화 기록 저장에 영향을 주는지는 확인하지 못했다.
4. 승인 답은 메서드별로 만든다. fileChange는 `item/started`를 itemId로 기억해 두었다가 경로를 보여 준다.

## 확인 못 한 것

- 저장소의 현재 구현 및 M4 실측과의 비교(읽기 거절).
- 승인 대기 중에 interrupt하거나 app-server가 죽는 경우, 100초보다 긴 대기.
- `acceptForSession`이 같은 파일에 다시 묻지 않는지, `acceptWithExecpolicyAmendment`가 어디에 저장되는지.
- 같은 대화를 두 프로세스가 동시에 여는 경우.
- 재개 때 `features.plugins=false`를 빼면 플러그인이 다시 붙는지. 웹 검색 설정이 사라진 것으로 보아 그럴 것으로 추정한다.

## 파일

- `lib.mjs`: 시험용 클라이언트. `p1_basic`, `p3_approval`, `p3b_filechange`, `p4_resume`, `p5_interrupt`(6번 포함), `p7_misc`(2, 7~10번), `p9_followup`, `p11_cleanup`: 시험 스크립트. `tick.mjs`: 오래 도는 명령.
- `logs\*.jsonl`: 주고받은 원문. `logs\*.out.txt`: 결과 요약.
- `ts\`, `ts_exp\`: 프로토콜 형식(`ts_exp`는 실험 기능 포함).
- 시험 대화 기록이 CODEX_HOME의 `sessions`에 남아 있다.
