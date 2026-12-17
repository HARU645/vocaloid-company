# M9 명세: Codex와 Claude를 자체 엔진으로 옮기고 Paseo를 뺀다

2026-12-17 작성. 방향은 `docs/engine-intent.md`, 공통 구조는 `docs/engine-design.md`다. 1절은 지휘자가 정한 요구사항이고, 2절부터는 architect가 채운다.

## 1. 요구사항

### 목표

Paseo를 지운 PC에서 Codex, Claude, 린(Gemini)이 동시에 일한다. 승인까지 채팅 안에서 끝난다.

### 범위

| 포함 | 제외 (다음 마일스톤) |
| --- | --- |
| Codex 드라이버, Claude 드라이버 | Codex와 Claude CLI의 자동 업데이트와 자기 시험 |
| 도는 중 승인(`needs_permission`)과 `approve`의 응답 | 새 화면, 작업별 worktree |
| 도는 중 지시(live steer) | 새 공급자 |
| Paseo 어댑터와 `@getpaseo/client` 제거 | |
| README, 안내문, 도구 설명, 역할 예시의 문구 갱신 | |

### 지킬 것

1. **지금 되는 일은 그대로 된다.** 모델, 사고 수준, 역할 지시문, 중단, 이어 시키기, 동시 실행, Codex의 도는 중 지시가 해당한다. 공급자 이름(`codex`, `claude`)과 역할 파일 형식은 바뀌지 않는다. 역할 파일에 적힌 모드(`auto`)도 그대로 받는다.
2. **웹을 읽는 일꾼에게 셸을 주지 않는다.** Claude에 도메인을 열면 셸을 도구 목록에서 뺀다. 나중에 `approve`로 도메인을 열어도 같다. Codex에는 도메인을 열 수 없다.
3. **묻지 않고 거절하던 것은 그대로 거절한다.** Claude의 폴더 밖 파일 수정과 허용 밖 웹 요청은 이유와 함께 거절하고 일을 계속하게 한다. 거절은 `refusals`에 남긴다. 지휘자는 린과 같은 방법(`approve`의 `folders`, `domains`)으로 열고 같은 대화로 잇는다.
   - 도메인을 열지 않은 Claude는 작업 폴더 밖 파일을 읽을 수 있다. 셸로 이미 읽을 수 있어 막아도 얻는 것이 없고, 참고할 다른 저장소를 못 읽어 일을 그르친다(실측 중 두 일꾼이 겪음). 로그인 정보가 있는 폴더(`src/approval/sensitive-folders.ts`)만 거절한다. 도메인을 연 Claude는 작업 폴더와 연 폴더만 읽는다.
4. **Codex의 샌드박스 밖 실행은 지휘자가 승인한다.** 지금은 하루가 Paseo 앱에서 승인한다. 앞으로는 `wait`, `gather`, `status`가 요청의 내용(명령, 폴더, 이유)을 보여 주고, 지휘자가 `approve`로 허용하거나 거절한다. 허용은 그 요청 하나에만 적용된다. 한 턴에 요청이 여러 개일 수 있다. 응답이 오지 않으면 1시간 뒤 거절하고 일을 계속한다.
5. **무인 승인 모드는 받지 않는다.** Codex `auto-review`와 `full-access`, Claude `auto`와 `bypassPermissions`가 해당한다.
6. **하루의 전역 설정이 일꾼에게 넘어가지 않는다.** 설정 폴더는 지금 쓰는 `worker-homes\codex`, `worker-homes\claude`를 그대로 쓴다. 다시 로그인하지 않는다. MCP 서버, 플러그인, 계정 커넥터는 없다.
7. **실행기는 어디에서 떠도 같게 돈다.** Claude 앱, ChatGPT 앱, 작업 스케줄러가 부모일 수 있다. 부모에게서 물려받은 환경 변수가 일꾼의 동작을 바꾸지 않게 한다.
8. **일꾼용 실행 파일은 하루가 평소 쓰는 것과 나눈다.** `clis\<CLI>\<버전>\` 구조를 린과 함께 쓴다. 다음 마일스톤에서 자동 업데이트를 얹을 수 있어야 한다. 이번에는 설치 명령만 만든다.
9. **중단하면 일꾼이 띄운 자식 프로세스도 끝난다.**
10. **Paseo 작업 ID(`vc-`로 시작하지 않는 ID)를 받으면** 옛 작업이라 볼 수 없다고 알리고 새로 맡기라고 안내한다.
11. **실측을 따른다.** `docs/m9-measured/codex.md`, `docs/m9-measured/claude.md`. 이어 시킬 때마다 잠금 설정을 모두 다시 준다. Codex의 `plugins` 기능을 끈다. Claude의 프로젝트 훅은 도메인을 연 일에서만 끈다.
12. 기존 작업 폴더(린의 옛 작업)의 `state.json`과 `job.json`을 계속 읽을 수 있다.

### 구조

- CLI마다 다른 내용은 드라이버 폴더 하나에만 둔다. 공통 코드(`runner`, `local-engine`, `job-store`)에 공급자 이름으로 갈라지는 분기를 만들지 않는다.
- Paseo 제거는 드라이버가 실제로 돈 뒤 별도 커밋으로 한다. 엔진 하나만 남으면 필요 없어지는 코드(라우터 등)도 같이 정리한다.
- Paseo의 코드(Apache-2.0)를 옮겨 쓰면 출처를 남긴다. 프로토콜은 실측 결과와 생성된 타입을 기준으로 새로 쓰는 편을 먼저 고려한다.

### 완료 기준

1. `npm run check`가 통과한다.
2. Paseo에 닿지 못하는 상태에서 Codex, Claude, 린을 동시에 맡겨 모두 결과를 받는다.
3. Codex의 샌드박스 밖 실행 요청이 `needs_permission`으로 보이고, 허용하면 실행되고, 거절하면 답변에 이유가 나온다.
4. Claude가 폴더 밖 쓰기를 거절당한 뒤 `approve`로 열어 주면 같은 대화에서 끝낸다.
5. 도메인을 연 Claude에 셸이 없고, 서브에이전트를 거쳐도 없다.
6. 도는 Codex와 Claude를 중단하면 자식 프로세스가 남지 않고, 다시 지시하면 같은 대화로 잇는다.
7. 서버를 껐다 켜도 도는 일과 승인 대기가 이어진다.

## 2. 구조

2절부터는 2026-12-17에 architect가 썼다. 타입과 함수의 모양은 틀 코드에 있고 여기에는 되풀이하지 않는다. 틀 코드와 이 문서가 다르면 타입은 코드를, 동작은 이 문서를 따른다.

```
MCP 도구 → Engine(LocalEngine) → 작업 폴더(job.json, state.json, inbox) ← 실행기(runJob) → WorkerDriver
                                                                         ├ StateWriter    ├ codex/
                                                                         ├ InboxWatcher   ├ claude/
                                                                         └ ApprovalDesk   └ agy/
```

| 파일 (`src/engine/local/`) | 맡은 일 |
| --- | --- |
| `drivers.ts` | 드라이버 목록. 서버와 실행기가 함께 쓴다. 새 CLI는 여기에 한 줄을 더한다 |
| `driver.ts` | 드라이버 인터페이스 |
| `runner.ts` | 잠금, 턴 순서, 최종 상태 |
| `inbox-watcher.ts` | 도는 동안 온 중단, 승인 답, 지시 |
| `approval-desk.ts` | 승인 요청의 ID, 시한, 답 |
| `state-writer.ts` | 도는 동안의 `state.json` 쓰기 |
| `cli-process.ts` | 환경 변수 거르기, 띄우기, 트리 끄기 |
| `cli-versions.ts` | `clis\<CLI>\<버전>\`과 `current.json` |
| `folders.ts` | CLI와 상관없는 폴더 검사 |

이렇게 정한 이유는 다음과 같다.

- **승인과 도는 중 지시는 드라이버가 실행기에게 받은 함수 두 개로 처리한다.** `requestApproval`은 드라이버가 부르고, `onSteerable`은 드라이버가 지시받을 함수를 내준다. 실행기는 공급자 이름을 모르고, 못 하는 CLI(agy)는 부르지 않으면 된다.
- **`state.json`의 `state`에는 `needs_permission`을 쓰지 않는다.** 실행기가 죽으면 승인 대기도 사라져야 하는데 파일만으로는 알 수 없다. `LocalEngine`이 잠금까지 보고 정한다.
- **승인 답도 inbox 파일이다.** 서버 두 개(stdio, HTTP)가 같은 일을 볼 수 있고, 서버를 다시 켜도 이어진다. 새 통신 방법이 필요 없다.
- **이벤트 해석(`turn-events.ts`)과 판정(`permissions.ts`, `approvals.ts`, `lockdown.ts`)은 프로세스를 모른다.** 실측 로그만으로 시험할 수 있다.

### 버린 대안

| 대안 | 버린 이유 |
| --- | --- |
| 공통 "JSON 이벤트 CLI" 기반 클래스 | agy는 줄 출력, Codex는 양방향 RPC, Claude는 SDK다. 겹치는 것은 환경 변수, 띄우기, 끄기뿐이다 |
| 실행기와 서버 사이의 소켓 통신 | 서버가 꺼진 동안 온 답과 다시 연결하는 일을 따로 다뤄야 한다 |
| Claude의 폴더 밖 쓰기도 승인 요청으로 | 요구사항 3이 거절하고 계속하는 방식을 정했다 |
| 승인 답을 `steer`로 받기 | 지시와 승인이 섞이면 허용한 적 없는 일이 허용될 수 있다 |
| Codex의 `acceptForSession` | 허용은 요청 하나에만 적용한다(요구사항 4) |
| Codex의 `request_permissions_tool` | 개발 중 기능이고 켜면 승인 형식이 바뀐다(실측) |
| agy의 프로세스 정리까지 `cli-process.ts`로 옮기기 | 이미 실측을 거쳐 돌고 있다. 환경 변수만 함께 쓴다 |

## 3. 파일 형식

`job.json`은 바뀌지 않는다. `state.json`에 선택 필드 두 개가 늘었다. 없으면 빈 배열로 읽는다.

| 필드 | 뜻 |
| --- | --- |
| `approvals` | 답을 기다리는 요청(`PendingApproval[]`). 턴이 끝난 상태에는 늘 빈 배열이다 |
| `uncertain` | 앞 턴에 들어갔는지 모르는 지시의 inbox 파일 이름 |

inbox 파일에 `...-answer.json`이 늘었다. 내용은 `{"request_id": string, "decision": "allow"|"deny", "reason": string|null}`이다. 형식이 틀리면 `readAnswer`는 null을 돌려주고, 감시자는 그 파일을 done으로 치운다. 옛 서버는 모르는 종류를 무시한다.

## 4. 실행기의 동작 규칙

### 턴 하나의 순서

1. inbox를 읽는다. 중단을 먼저 처리한다(지금과 같다). 이때 보이는 `answer`는 주인이 없으므로 done으로 치운다.
2. 새 상태를 쓴다. `approvals`와 `uncertain`은 비운다.
3. `StateWriter`, `ApprovalDesk`, `InboxWatcher`를 만들고 `runTurn`을 부른다.
4. `runTurn`이 끝나면 `watcher.stop()` → `desk.close()` → `writer.stop()` → 남은 이벤트 기록 순서로 기다린다.
5. 최종 상태를 쓰고 `taken`을 done으로 옮긴다. 남은 `answer`도 치운다.

`refusals`는 드라이버가 돌려준 것 뒤에 `desk.refusals`를 붙인다.

### 감시자

`pollMs`(기본 300ms)마다 inbox를 한 번 읽는다. 앞 처리가 끝나기 전에 다음 처리를 시작하지 않는다. 한 번에 다음 순서로 한다.

1. **중단.** `initial`의 마지막 이름보다 뒤의 `cancel`이 있으면 `onCancel`을 한 번 부르고 그 뒤로는 아무것도 하지 않는다. 실행기의 `onCancel`은 `desk.close()` 다음에 `abort()`를 부른다.
2. **승인 답.** 이름 순서대로 `desk.answer`를 부르고 파일을 done으로 치운다. 모르는 요청의 답도 치운다. `desk.answer`가 던지면 파일을 남기고 다음 번에 다시 한다.
3. **시한.** `desk.expire()`를 부른다.
4. **지시.** 아직 가져가지 않은 `prompt`를 이름 순서대로 넘긴다.

파일을 읽지 못하면 다음 번에 다시 한다. 감시자의 오류로 턴을 실패시키지 않는다.

### 도는 중 지시

- 열린 권한(`grants`)이 든 지시는 넘기지 않는다. 그 뒤의 지시도 순서를 지키려고 넘기지 않는다.
- **넘기기 전에 `saveTaken`으로 이름을 먼저 적는다.** 쓰지 못하면 넘기지 않는다.
- `steer`가 false를 돌려주면 `taken`에서 빼고 inbox에 둔다. 드라이버가 `onSteerable`을 다시 부를 때까지 더 넘기지 않는다.
- 넘긴 지시는 그 턴의 것이다. 중단하면 함께 버린다.
- `TurnOutcome.unconfirmed`에 든 지시는 `cancelled`가 아니면 최종 `taken`에서 빼고 `uncertain`에 적는다. inbox에 남아 있으므로 바로 다음 턴이 된다. 다음 턴은 그 지시 앞에만 다음 문장을 붙인다: `[아래 지시는 앞 턴에 이미 전달됐을 수 있습니다. 대화에 있고 처리했으면 다시 하지 말고 남은 일만 하세요.]`

| 멈춘 때 | 결과 |
| --- | --- |
| `taken`에 적기 전 | inbox에 있으므로 다음 실행기가 처리한다 |
| 적은 뒤, 턴이 끝나기 전에 실행기가 죽음 | 작업은 `failed`(`INTERRUPTED_MESSAGE`). 지시는 done으로 가고 다시 돌지 않는다. 처음 지시와 같은 규칙이다 |
| 넘겼고 CLI가 확인 없이 끝남 | `uncertain`으로 다음 턴에 다시 보낸다 |

조용히 사라지는 지시는 없다. 두 번 처리될 수 있는 경우는 마지막 줄뿐이고 일꾼에게 그 사실을 알린다.

### 승인

- ID는 `req-`와 16진수 8자리다. 요청마다 새로 만든다.
- 여러 요청이 함께 기다릴 수 있다. 하나에 답해도 나머지는 그대로다.
- `request`: 목록을 저장한 뒤 기다린다. 저장하지 못하면 지휘자가 볼 수 없으므로 이유와 함께 `deny`로 답한다.
- `answer`: 목록에서 뺀 상태를 저장한 뒤 드라이버에 답한다. 저장하지 못하면 요청을 그대로 두고 던진다. 같은 요청의 두 번째 답은 false다.
- 시한은 `requestedAt`부터 1시간이다. 지나면 `deny`이고 이유는 `1시간 안에 답이 없어 거절했습니다`다. `timeoutMs`를 바꿔도 문구에 "답이 없어"가 들어간다.
- `close` 뒤에는 남은 요청과 새 요청 모두 `aborted`다. `aborted`는 `refusals`에 남기지 않는다.
- 거절과 시한 만료는 `desk.refusals`에 남긴다. 명령은 `{kind:"command", target:<명령>}` 하나, 파일은 파일마다 `{kind:"write", target:<경로>}`다. `reason`은 지휘자가 적은 이유이고, 적지 않았으면 `지휘자가 거절했습니다`다. 드라이버에 주는 `reason`은 적지 않았으면 null이다.

| 상황 | 결과 |
| --- | --- |
| 승인 대기 중 중단 | 10초 안에 `cancelled`. 명령은 실행되지 않는다 |
| 서버 재시작 | 실행기가 따로 돌므로 그대로 기다린다. 새 서버의 `status`에 같은 요청이 보인다 |
| 실행기가 죽음 | `failed`. `approvals`는 빈 배열로 보인다. 다음 실행기의 `recover`가 파일에서도 비운다 |

### StateWriter

쓰기는 한 줄로 선다. `update`는 바뀐 필드만 합친다. 진행 상황을 쓸 때 `approvals`나 `taken`이 옛 값으로 돌아가면 안 된다. `onConversation`은 `update`로 바로 쓰고, 실패는 무시한다. 쓸 때마다 `updatedAt`을 바꾼다.

### 프로세스

- `workerEnv`는 `INHERITED_ENV`에 맞는 이름을 빼고 `extra`를 더한다. agy도 이 함수를 쓴다.
- `launchCli`는 셸 없이 `windowsHide`로 띄운다. Windows가 아니면 `detached`로 띄워 프로세스 그룹을 만든다.
- `killTree`는 Windows에서 `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F`를 쓰고, 그 밖에서는 `process.kill(-pid, "SIGKILL")`을 쓴다. 이미 끝난 프로세스면 바로 돌아온다.

## 5. 서버와 MCP 도구

### LocalEngine

- **`needs_permission`**: 파일의 `state`가 `running`이고 잠금이 잡혀 있고 `approvals`가 비어 있지 않을 때다. 셋 중 하나라도 아니면 `status.approvals`는 빈 배열이다. 안쪽의 `read()`는 계속 `running`을 돌려준다. `status`, `result`, `answer`, `cancel`이 밖으로 내보낼 때만 바꾼다. 그래야 `steer`, `grant`, `cancel`의 기존 판정이 그대로 맞는다.
- **`start`**는 `checkGrants({folders: [], domains})`도 불러 문제가 있으면 `invalid_input`으로 거절한다. 검사 순서는 checkWorkspace 다음, check 앞이다.
- **`steer`**: 드라이버가 `liveSteer`이고 도는 중이면 최대 3초 동안 100ms마다 그 이름이 `taken`에 들어가는지 본다. 들어가면 `applied`, 아니면 `queued`다. `liveSteer`가 아니면 바로 `queued`다. 돌고 있지 않으면 지금처럼 `applied`다.
- **`answer`**: 기다리는 요청에 없으면 `invalid_input`이다. 문구에 이미 끝났거나 시한이 지났을 수 있다는 것과 `status`로 확인하라는 말을 담는다. 있으면 답 파일을 넣고 최대 5초 동안 그 ID가 사라지기를 기다려 그때의 상태와 남은 요청을 돌려준다. 5초 안에 사라지지 않으면 그 요청이 남은 채로 돌려준다.
- **`grant`**: 승인을 기다리는 중이면 `request_id`로 먼저 답하라고 안내한다. 코드는 지금처럼 `invalid_input`이다.
- **`vc-`로 시작하지 않는 ID**: `job_not_found`. 문구는 `작업 "<ID>"는 Paseo로 맡긴 옛 작업이라 볼 수 없습니다. 같은 일을 새로 맡기세요.`다.
- 오래된 작업을 지울 때 inbox에 `answer`만 남은 것은 빈 것으로 본다.

### 승인 요청을 보여 주는 모양

`wait`와 `gather`의 `needs_attention[]`은 `{job_id, state, approvals}`다. `status`에는 `approvals`가 늘 있다. 항목은 `src/mcp/approvals.ts`의 `ApprovalView`다.

```json
{"request_id": "req-1a2b3c4d", "kind": "command", "command": "npm install", "cwd": "D:\\proj",
 "files": [], "host": null, "reason": "패키지 설치", "requested_at": "...", "expires_at": "..."}
```

명령은 길어도 자르지 않는다. 숨은 부분을 승인하게 되기 때문이다. `wait`에서 `result`가 `needs_permission`을 돌려준 일은 `status`를 다시 읽어 요청을 채운다. `gather`는 지금처럼 다른 일이 도는 동안 계속 기다린다. 이 점을 도구 설명에 적는다.

넣은 ID를 하나도 찾지 못한 오류에는 첫 번째 `unknown`의 문구를 붙인다. 옛 Paseo ID만 넣었을 때 안내가 보이게 하기 위해서다.

### approve

입력에 `request_id`와 `decision`(`allow`, `deny`)을 더한다. 기존 입력은 그대로다.

| 입력 | 처리 |
| --- | --- |
| `folders`나 `domains`만 | 지금과 같다 |
| `request_id`와 `decision` | `engine.answer`. 요청 하나에만 답한다 |
| 둘 중 하나만 | `invalid_input` |
| `request_id`나 `decision`을 `folders`, `domains`와 함께 | `invalid_input`. 따로 부르라고 안내한다 |
| `deny`와 `text` | `text`가 거절 이유가 된다 |
| `allow`와 `text` | `invalid_input`. 지시는 `steer`로 보내라고 안내한다 |

답하면 `{job_id, request_id, decision, state, approvals}`를 돌려준다. `approvals`는 남은 요청이다.

`allow`이고 `confirmed_by_user`가 true가 아니면 먼저 `status`로 요청을 찾아 `sensitiveRequestReason`을 부른다. 이유가 있으면 `confirmation_required`다. 이 함수는 파일 요청의 경로만 본다. 명령은 글자로 거르지 않는다. 같은 일을 하는 명령을 여러 모양으로 쓸 수 있어 믿을 수 없는 안전장치가 된다. 대신 도구 설명에 명령 전체를 읽고, 안내문의 다섯 가지에 해당하면 하루에게 먼저 물으라고 적는다. 허용한 명령은 샌드박스 밖에서 인터넷까지 쓰며 돈다는 것도 적는다.

도구 설명, `instructions.ts`, `NETWORK_OUTPUT`에서 Paseo 문구와 "gemini만"이라는 설명을 고친다. 서버 버전은 `0.9.0`이다.

## 6. Codex 드라이버

### 검사

| 함수 | 규칙 |
| --- | --- |
| `check` | 버전이 없으면 `npm run install:codex`를, `worker-homes\codex\auth.json`이 없으면 로그인 명령을 안내한다. 파일의 존재만 본다 |
| `checkMode` | 생략과 `auto`만 받고 `auto`를 돌려준다. `auto-review`, `full-access`는 왜 안 되는지, 그 밖은 쓸 수 있는 값을 알린다 |
| `checkWorkspace` | `homeOverlapReason` |
| `checkGrants` | 도메인이 하나라도 있으면 거절하고 claude나 gemini에 맡기라고 안내한다. 폴더는 `unsafeWriteReason` |
| `runTurn` | 턴마다 `movedReason`, `checkWorkspace`, `checkGrants`, `versions.forJob`, 로그인 파일을 다시 본다. 걸리면 프로세스를 띄우지 않고 `failed` |

읽기로 연 폴더는 받아서 기록만 한다. Codex는 원래 읽을 수 있다. 거절하면 지휘자가 공급자마다 다르게 불러야 한다.

### 잠금 설정

`threadSettings`는 `ThreadSettings` 타입에 적힌 값을 그대로 채운다. `writable_roots`는 쓰기로 연 폴더만이다. `developerInstructions`는 역할 지시문이 있을 때만 넣는다. 임시 폴더는 열어 둔다. 지금도 열려 있고, 막으면 테스트 실행이 깨진다. 사고 수준은 `turn/start`의 `effort` 한 곳에만 준다.

`lockdownMismatch`는 다음이 모두 맞아야 null이다: `approvalPolicy`가 `on-request`, `approvalsReviewer`가 `user`, `sandbox.type`이 `workspaceWrite`, `networkAccess`가 정확히 `false`, `writableRoots`가 요청한 것과 같은 집합(순서 무시, Windows는 대소문자 무시), `model`이 같음. 빠진 값은 다른 것으로 본다.

### 턴 하나

1. `codex app-server`를 띄운다. cwd는 작업 폴더, 환경은 `workerEnv({CODEX_HOME})`다.
2. `initialize`(`experimentalApi: false`) → `initialized`.
3. 모델을 생략했으면 `model/list`에서 `isDefault`인 것을 쓴다. 없으면 `failed`.
4. 첫 턴은 `thread/start`, 다음 턴은 `thread/resume`. 설정은 둘 다 전부 준다.
5. `lockdownMismatch`가 있으면 `turn/start`를 보내지 않고 `failed`.
6. `turn/start`. 성공하면 `onConversation`과 `onSteerable`을 부른다. 시작하지 못한 대화는 이어 갈 수 없으므로 그 전에는 부르지 않는다.
7. 우리 스레드의 `turn/completed`를 기다린다. 하위 에이전트 스레드의 것은 무시한다.
8. `onSteerable(null)` → stdin 닫기 → 2초 안에 끝나지 않으면 `killTree`.

2~6번의 요청은 각각 60초 안에 답이 없으면 `failed`다. 없는 대화(`no rollout found`)는 새로 맡기라고 안내한다.

중단: 기다리던 승인에는 `aborted`가 오므로 `cancel`로 답한다 → `turn/interrupt` → `turn/completed`를 최대 3초 기다림 → `killTree`. 턴을 시작하기 전이면 바로 `killTree`. 결과는 늘 `cancelled`다. 중단 때는 stdin을 먼저 닫지 않는다.

### 승인과 지시

- 다루는 요청은 `item/commandExecution/requestApproval`과 `item/fileChange/requestApproval` 둘이다. 나머지는 `RpcError(METHOD_NOT_FOUND)`로 답한다.
- 명령의 `host`는 `networkApprovalContext.host`다. 파일 요청의 `files`는 `filesOf(itemId)`로 채운다. 모르면 빈 배열로 두고 요청은 그대로 올린다.
- 답은 `allow` → `accept`, `deny` → `decline`, `aborted` → `cancel`이다.
- `deny`에 이유가 있으면 `decline`을 보낸 뒤 `turn/steer`로 `[승인 거절] 이유: <이유>`를 보낸다. 실패해도 무시한다.
- `steer`는 `turn/steer`에 `expectedTurnId`를 넣는다. 성공하면 true, RPC 오류면 false다. 5초 안에 답이 없거나 연결이 끊기면 true이고 `unconfirmed`에 넣는다. 늦게 성공 답이 오면 뺀다.

### 결과

- 최종 답변은 우리 스레드의 `agentMessage` 중 마지막 `final_answer`다. 없으면 `turn.items`의 마지막 `agentMessage`, 그것도 없으면 `phase`가 null인 마지막 메시지다. `commentary`는 쓰지 않는다. 비어 있으면 `failed`다.
- `turn.status`가 `completed`면 done, `failed`면 failed다. 중단을 부탁하지 않았는데 `interrupted`면 failed로 돌려주고 steer로 이어 시키라고 안내한다.
- 오류 문구: `unauthorized`는 로그인, `usageLimitExceeded`와 `rateLimitExceeded`는 사용량 한도, `modelNotFound`는 모델 이름을 확인하라고 안내한다. 나머지는 원문을 담는다.
- `progress.toolCalls`는 `item/started` 중 `commandExecution`, `fileChange`, `webSearch`, `imageView`, 이름이 `ToolCall`로 끝나는 것을 센다. `lastTool`은 그 `type`이다. 모든 스레드를 센다.
- `edited`는 `item/completed`의 `fileChange` 중 `status`가 `completed`인 것이다.

## 7. Claude 드라이버

### 검사

`check`는 버전이 없거나 `MIN_CLAUDE_VERSION`보다 낮으면 `npm run install:claude`를, `worker-homes\claude\.credentials.json`이 없으면 로그인 명령을 안내한다. 버전은 점으로 나눈 숫자로 비교한다. SDK와 버전이 달라도 최소 버전 이상이면 돈다. `checkMode`는 생략과 `acceptEdits`만 받는다. `auto`와 `bypassPermissions`는 이유와 함께 거절한다. `checkGrants`는 `unsafeWriteReason`이다. 나머지는 Codex와 같다. `parseEffort`가 실패하면 띄우지 않고 `failed`다.

### 옵션

"연 일"은 `grants.domains`가 비어 있지 않은 일이다. 한번 열면 그 작업이 이어지는 동안 계속 연 일이다.

| 옵션 | 닫힌 일 | 연 일 |
| --- | --- | --- |
| `tools` | Task, TaskStop, Bash, PowerShell, Read, Write, Edit, NotebookEdit, Glob, Grep, Skill | Task, Read, Write, Edit, NotebookEdit, Glob, Grep, WebFetch |
| `disallowedTools` | WebFetch, WebSearch | Bash, PowerShell, Monitor, WebSearch |
| `allowedTools` | Bash, PowerShell | 없음 |
| `settings` | `autoMemoryEnabled: false` | `autoMemoryEnabled: false`, `disableAllHooks: true` |

둘 다 `permissionMode: acceptEdits`, `settingSources: ["project"]`, `strictMcpConfig: true`, `mcpServers: {}`, `settingsDelivery: "initialize"`다. 모델은 생략하면 `DEFAULT_MODEL`이다. `systemPrompt`는 `claude_code` preset에 역할 지시문을 `append`로 붙이고 매 턴 같은 값을 준다. 환경은 `workerEnv({CLAUDE_CONFIG_DIR, ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_AUTOUPDATER: "1"})`이다.

- `additionalDirectories`에는 쓰기로 연 폴더만 넣는다. 넣으면 쓰기가 묻지 않고 허용된다(실측). 읽기로 연 폴더는 콜백이 허용한다.
- 첫 턴은 `sessionId`에 새 UUID를, 다음 턴은 `resume`을 준다. 둘을 함께 주지 않는다.
- 자동 메모리를 끄는 이유: 같은 폴더의 모든 일이 메모리를 함께 쓴다. 웹을 읽은 일이 남긴 글을 셸이 있는 다음 일이 지시로 읽을 수 있다.

### 권한 판정

훅과 콜백이 `judgeTool` 하나를 쓴다. 훅은 거절이면 `deny`, 허용한 WebFetch면 `allow`, 나머지는 `{}`다. 콜백은 허용된 읽기만 `allow`하고 나머지는 모두 거절한다. 허용된 쓰기가 콜백까지 왔다면 CLI가 따로 지키는 파일(`.claude`, `.mcp.json`)이므로 거절하고 기록한다.

| 도구 | 닫힌 일 | 연 일 |
| --- | --- | --- |
| Bash, PowerShell, TaskStop, Skill | 허용 | 거절 |
| Agent, Task | 허용 | 허용 |
| Read, Glob, Grep | `sensitiveReason`에 걸리는 곳만 거절. 작업 폴더와 연 폴더 안이면 걸려도 허용 | 작업 폴더와 연 폴더(읽기, 쓰기)만 |
| Write, Edit, NotebookEdit | 작업 폴더와 쓰기로 연 폴더만 | 같음 |
| WebFetch | 거절 | `http`나 `https`이고 호스트가 연 도메인과 정확히 같을 때만. 하위 도메인은 다른 도메인이다 |
| WebSearch, Monitor, 모르는 도구 | 거절 | 거절 |

- 경로 칸은 Read, Write, Edit가 `file_path`, NotebookEdit가 `notebook_path`, Glob과 Grep이 `path`(생략하면 작업 폴더)다. Glob의 `pattern`이 절대 경로이거나 `..`를 담으면 첫 와일드카드 앞의 폴더도 판정한다. 필요한 경로가 문자열이 아니면 거절한다.
- 상대 경로는 작업 폴더 기준이다. `~`는 홈이다. Windows에서 `/c/...`는 `C:\...`로 읽는다. 그다음 `realTarget`으로 링크를 푼다. 작업 폴더 안의 링크가 밖을 가리키면 밖이다.
- **이 일의 기록은 늘 읽을 수 있다.** claude는 긴 도구 결과를 `<설정 폴더>\projects\<폴더>\<대화 ID>\` 아래에 두고 다시 읽는다. 대화 ID가 다른 폴더는 허용하지 않는다.
- 거절은 `refusals`에 남긴다. 읽기와 쓰기는 실제 경로, 셸은 `command`와 명령, WebFetch는 `network`와 호스트, 나머지는 `other`와 도구 이름이다. 같은 `kind`와 `target`은 한 번만 남긴다.
- 거절 문구에는 이유와 함께 허용된 방법으로 계속하고 마지막 답변에 못 한 일을 적으라는 말을 담는다.
- `interrupt: true`는 쓰지 않는다. 판정 중 오류가 나면 거절한다.

### 웹 안내

본체는 WebFetch를 부를 수 없고 서브에이전트만 부를 수 있다(실측). 시스템 프롬프트는 첫 턴의 것이 계속 쓰이므로, `turnPrompt`가 연 일의 매 턴 지시문 앞에 붙인다: `[웹 페이지는 Agent 도구로 web-fetch 서브에이전트에게 맡겨 읽는다. 직접 WebFetch를 부르면 실패한다. 열린 도메인: a.com, b.com]`. 닫힌 일에서는 지시문을 바꾸지 않는다.

### 입력을 닫는 시점

`quietMs()`는 새 메시지가 그만큼 오지 않으면 끝내도 되는 시간이다. 위에서부터 먼저 맞는 줄을 쓴다.

| 상태 | 값 |
| --- | --- |
| `origin` 없는 result를 아직 받지 못함. 또는 마지막 result 뒤에 `init`이나 `assistant`가 와서 새 턴이 도는 중 | null |
| 남은 백그라운드 작업에 `local_agent`가 있음 | null |
| 다른 백그라운드 작업이 남음 | 마지막 result부터 `BACKGROUND_SHELL_MS`까지 남은 시간. 0보다 작으면 0 |
| 확인되지 않은 지시가 있음 | `UNCONFIRMED_MS` |
| 마지막 result 뒤에 백그라운드 작업이 모두 끝남 | `FOLLOW_UP_MS` |
| 그 밖 | 0 |

지시가 들어갔는지는 `assistant`와 `result`의 `user_message_uuids`로 확인한다. 이 칸은 SDK 타입에 있지만 실측하지 않았다. 받은 메시지 어디에도 이 칸이 없었으면, 지시를 넣은 뒤 본체의 도구 결과와 그 뒤의 본체 `assistant`를 모두 봤을 때 들어간 것으로 본다. 본체의 메시지는 `parent_tool_use_id`가 null인 것이다. 첫 지시문은 확인 대상이 아니다.

끝낼 때: `onSteerable(null)` → 입력 닫기 → 5초 안에 끝나지 않으면 `killTree`. 백그라운드 명령이 남은 채 시간이 다 됐으면 기다리지 않고 바로 `killTree`.

중단: `interrupt()` → 최대 3초 → 살아 있으면 `killTree` → 반복이 끝난 것을 확인. `abort()`와 `close()`는 부르지 않는다. 자식이 남는다(실측). SDK가 `spawn`에 넘기는 `signal`도 프로세스에 걸지 않는다. 결과는 늘 `cancelled`다.

### 결과

- `is_error`로 판정한다. `subtype`은 보지 않는다. result를 받은 뒤의 예외는 무시한다.
- `origin`이 없는 result 중 마지막이 본 답변이다. 그 뒤에 온 `origin`이 있는 답변은 빈 줄과 `[백그라운드 작업이 끝난 뒤]` 아래에 순서대로 붙인다. 뒤의 것이 실패해도 본 답변은 남는다.
- 셸을 10분 뒤에 껐으면 답변 끝에 `[끝나지 않은 백그라운드 명령 N개를 껐습니다]`를 붙인다.
- 본 답변이 비어 있으면 `failed`다.
- 로그인(`authentication_failed`, `Not logged in`), 사용량 한도, 없는 모델(`api_error_status` 404)은 안내 문구로 바꾼다. 나머지는 `errors`나 본문의 원문을 담는다.
- `edited`는 `tool_use_result`에 문자열 `filePath`와 `structuredPatch`가 함께 있는 것이다. `progress`는 `assistant`의 `tool_use`를 센다. 서브에이전트 것도 센다.
- `onConversation`은 `init`을 받았을 때 부른다.

## 8. 설치

`scripts/install-cli.mjs <agy|codex|claude> [원본]` 하나가 세 CLI를 설치한다. `install-agy.mjs`는 지운다. 명령은 `npm run install:agy`(이름 유지), `install:codex`, `install:claude`다. 내려받지 않고 PC에 있는 것을 복사한다.

| CLI | 기본 원본 | 복사하는 것 | 실행 파일 |
| --- | --- | --- | --- |
| agy | `%LOCALAPPDATA%\agy\bin\agy.exe` | 파일 하나 | `agy.exe` |
| codex | `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`의 실제 폴더의 상위(배포 폴더) | 폴더 전체, 약 590MB | `bin\codex.exe` |
| claude | `node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe` | 파일 하나, 319MB | `claude.exe` |

- codex는 exe 하나만 복사하면 안 된다. 샌드박스 도우미(`codex-resources\codex-windows-sandbox-setup.exe`, `codex-command-runner.exe`)와 `codex-path\rg.exe`가 같은 배포 폴더에 있다. `codex-package.json`이나 샌드박스 도우미가 없으면 복사하지 않고 오류를 낸다.
- claude는 SDK에 함께 온 것을 쓴다. 같은 버전끼리 시험된 짝이다. 하루가 설치한 것은 스스로 업데이트되어 버전이 어긋난다. SDK를 올리면 `install:claude`를 다시 부른다.
- 순서: `clis\<CLI>\staged-<pid>`에 복사 → 복사본의 `--version` 출력에서 처음 나오는 `\d+\.\d+\.\d+[\w.-]*`를 버전으로 읽음 → 버전 폴더로 이름 바꾸기 → `current.json` 쓰기. 같은 버전이 있으면 복사본을 버리고 `current.json`만 쓴다. 실패하면 `current.json`을 건드리지 않고 복사본을 지운다.
- 홈은 `VOCALOID_HOME`, 없으면 `%USERPROFILE%\.vocaloid-company`다.

다음 마일스톤의 자동 업데이트는 `CliVersions`의 `setCurrent`, `prune`, `blocked`를 그대로 쓴다. 지금은 Codex와 Claude의 `blocked`를 읽지 않는다.

## 9. Paseo 제거

`from-env.ts`는 이미 새 작업을 모두 자체 엔진으로 보낸다. Paseo 쪽은 컴파일만 유지한다. 12절의 확인이 끝난 뒤 별도 작업(담당 P)으로 지운다.

- 지운다: `src/engine/paseo/`, `src/engine/router.ts`, `@getpaseo/client`, 테스트 `paseo-engine`, `paseo-mapping`, `m2-mapping`, `m4-mapping`, `m6-router`, `m7-approve`의 PaseoEngine 사례. 지우기 전에 엔진과 상관없는 사례(무인 모드 거절, Codex 도메인 거절)가 m9 테스트에 있는지 본다.
- `engineFromEnv`는 `LocalEngine`을 바로 돌려준다.
- `JobStatus`의 `network`, `progress`, `refusals`, `grants`, `edited`, `JobResult`의 같은 칸, `CancelOutcome.droppedInstructions`에서 null을 뺀다.
- 남긴다: `Engine` 인터페이스(MCP 테스트의 가짜 엔진이 쓴다), 민감 폴더 목록의 `.paseo`, `INHERITED_ENV`의 `PASEO`, 옛 ID 안내 문구.
- 문서: README, `AGENTS.md`, `docs/intent.md`, `roles.example/engineer-online.md`, `docs/milestones.md`, `docs/decisions.md`를 고친다. `docs/paseo-notes.md`는 지운다. 옛 결정과 옛 명세는 기록이므로 고치지 않는다.

## 10. 일 나누기

P를 뺀 담당은 모두 동시에 시작한다. 자기 칸의 파일만 고친다. 남의 파일이 틀렸으면 고치지 말고 보고한다. 틀 코드의 공개된 이름과 타입은 바꾸지 않는다.

| 담당 | 고치는 파일 |
| --- | --- |
| A 공통 | `src/engine/local/`의 바로 아래 파일 전부, `src/engine/local/agy/`, `src/engine/`의 바로 아래 파일, `src/paths.ts`, `src/http/handler.ts`(주석) |
| M MCP | `src/mcp/` |
| S 설치 | `scripts/`, `package.json`의 `scripts` 칸 |
| B Codex | `src/engine/local/codex/` |
| C Claude | `src/engine/local/claude/` |
| T1 테스트(공통, MCP, 설치, 조립) | `test/m9-codex-*`, `test/m9-claude-*`를 뺀 `test/` |
| T2 테스트(Codex, Claude 드라이버) | `test/m9-codex-*`, `test/m9-claude-*` |
| P Paseo 제거 | 나머지가 끝난 뒤 9절의 파일 |

- A는 `cli-process.ts`와 `realTarget`을 먼저 끝낸다. B와 C는 기다리지 않고 시그니처대로 부른다.
- B와 C는 자기 폴더 안에 파일을 더해도 된다. 실행 중인 전체 테스트가 남의 미완성 때문에 실패할 수 있으므로 자기 범위의 실패만 본다.
- T1과 T2는 구현을 읽지 않고 이 문서와 틀 코드의 타입만 본다. 구현이 끝나기 전에는 "구현되지 않음"으로 실패하는 것이 정상이다.

| 파일 | 할 일 |
| --- | --- |
| A `approval-desk.ts`, `inbox-watcher.ts`, `state-writer.ts` | 4절 |
| A `runner.ts` | `watchCancel`과 `progressWriter`를 새 파일로 바꾸고 4절의 순서로 잇는다. `recover`에서 `approvals`를 비운다 |
| A `job-store.ts`, `local-engine.ts` | 답 읽고 쓰기, 5절 |
| A `cli-process.ts`, `paths.ts` | 4절의 프로세스, `realTarget` |
| A `agy/driver.ts` | 환경 변수를 `workerEnv`로. 다른 동작은 그대로 |
| M `src/mcp/` | 5절. `approvals.ts`, `wait.ts`, `gather.ts`, `tools/`, `instructions.ts`, `server.ts`의 버전 |
| S `scripts/install-cli.mjs`, `package.json` | 8절 |
| B `rpc.ts` | 줄 나누기, 요청 짝 맞추기, 서버 요청에 답하기. 읽지 못한 줄은 `onRaw`에만 남긴다 |
| B `lockdown.ts`, `approvals.ts`, `turn-events.ts`, `session.ts`, `driver.ts` | 6절 |
| C `permissions.ts`, `options.ts`, `user-input.ts`, `turn-events.ts`, `session.ts`, `driver.ts` | 7절. SDK 본체는 `session.ts`에서 `await import`로 불러온다 |

### 완료 기준

1. `npm run typecheck`, `npm run lint`, `npm test`가 통과한다. 기존 테스트 525개 중 명세가 바뀌지 않은 것은 고치지 않고 통과한다.
2. `src`에 "구현되지 않음"이 남지 않는다.
3. `src/engine/local/`의 바로 아래 파일 중 `drivers.ts` 말고는 `codex`, `claude`, `gemini`로 갈라지는 조건이 없다.
4. `@getpaseo/client`를 부르는 곳은 `src/engine/paseo/`뿐이고, P가 끝나면 없다.

## 11. 시험 항목

테스트 파일은 `test/m9-<주제>.test.ts`다. 시간은 주입한 `now`, `pollMs`, `approvalTimeoutMs`로 줄인다. 진짜 CLI와 로그인은 쓰지 않는다. Ubuntu와 Windows에서 모두 돌아야 한다.

**가짜 CLI.** Codex는 stdin과 stdout으로 JSON을 주고받는 Node 스크립트를 만들고 `launch`를 바꿔 띄운다. Claude는 `query`에 가짜를 넣어 정한 메시지를 차례로 준다. `check`를 통과시키려면 임시 홈에 빈 실행 파일, `current.json`, 로그인 파일을 만든다. 메시지 모양은 `docs/m9-measured/`의 예시를 쓴다.

| 주제 | 기대값 |
| --- | --- |
| 승인: 기본 | 요청하면 `status`가 `needs_permission`이고 내용이 그대로 보인다. 허용하면 드라이버가 `allow`를 받고 일이 끝난다. 거절하면 이유가 드라이버와 `refusals`에 있다 |
| 승인: 여럿 | 요청 둘 중 하나에 답하면 다른 하나는 남고 상태는 `needs_permission`이다 |
| 승인: 경계 | 시한이 지나면 `deny`. 두 번째 답과 모르는 ID는 `invalid_input`. 중단하면 `aborted`이고 `refusals`에 없다. 진행 상황을 쓴 뒤에도 요청이 사라지지 않는다 |
| 승인: 재시작 | 새 `LocalEngine`에서도 같은 요청이 보이고 답할 수 있다. 잠금이 없으면 `failed`이고 `approvals`는 빈 배열이다 |
| 지시 | 도는 중 지시가 같은 턴에 들어가고 `applied`다. `taken`에 적힌 뒤에 `steer`가 불린다. false면 다음 턴에 한 번 돈다. `unconfirmed`면 안내 문장과 함께 한 번 더 돈다. 중단 뒤에는 넘기지 않는다. `grants`가 든 지시와 그 뒤는 다음 턴이다 |
| 옛 기록 | `approvals`와 `uncertain`이 없는 `state.json`을 읽고 이어서 돌린다 |
| 환경 | `claudecode`, `Anthropic_Api_Key`처럼 대소문자가 달라도 빠진다. `PATH`는 남는다. `extra`가 이긴다 |
| 트리 | 손자까지 띄운 Node 프로세스가 모두 사라진다 |
| MCP | 5절의 입력 표 전부. 민감한 파일은 `confirmation_required`, `confirmed_by_user`면 통과. 거절에는 묻지 않는다. `wait`, `gather`, `status`의 `approvals` 모양. 옛 ID의 문구 |
| Codex: 설정 | 새 대화와 이어 하기의 설정이 같다. 응답의 값을 하나씩 바꾸면 `turn/start`가 가지 않는다 |
| Codex: 승인 | 같은 번호의 서버 요청과 우리 요청이 섞이지 않는다. 파일 요청에 경로가 채워진다. 모르는 요청에 오류로 답한다. 세 결정의 답이 맞다 |
| Codex: 결과 | `commentary`는 답변이 아니다. 하위 스레드의 `turn/completed`로 끝나지 않는다. 프로세스가 죽으면 `failed`. 오류 문구 |
| Codex: 검사 | 모드 표, 도메인 거절, 쓰기 폴더만 `writable_roots`에 들어감 |
| Claude: 판정 | 7절의 표 전부. 작업 폴더 안의 링크가 밖을 가리키는 경우, 아직 없는 파일, `..`, 하위 도메인, `docs.python.org`, 다른 대화의 기록 폴더 |
| Claude: 옵션 | 연 일의 `tools`에 셸이 없다. 나중에 도메인을 연 일도 같다. 읽기 폴더가 `additionalDirectories`에 없다. 첫 턴과 이어 하기가 같은 권한 옵션을 준다 |
| Claude: 결과 | 두 번째 result가 본 답변을 덮지 않는다. `subtype: success`에 `is_error: true`면 `failed`. result 뒤의 예외는 무시. `quietMs` 표 전부 |
| Claude: 검사 | 최소 버전, 모드, 틀린 사고 수준 |
| 설치 | 임시 홈에 실행 파일을 원본으로 주면 버전 폴더와 `current.json`이 생긴다. codex 원본에 도우미가 없으면 실패하고 `current.json`이 그대로다 |
| 조립 | `createDrivers`의 공급자는 `codex`, `claude`, `gemini`다 |

## 12. 진짜 CLI로 확인할 것

가짜로는 알 수 없는 것이다. Paseo를 지우기 전에 1절의 완료 기준 2~7번과 함께 확인한다.

1. 복사한 codex 폴더에서 샌드박스가 관리자 확인 창 없이 돈다. 폴더 밖 쓰기와 curl이 막힌다.
2. 승인을 10분 넘게 기다려도 이어진다. 1시간을 그대로 기다리는 시험은 한 번이면 된다.
3. 승인 대기 중에 중단하면 명령이 실행되지 않고 프로세스가 남지 않는다.
4. 쓰기로 연 폴더의 `.git`을 Codex가 고칠 수 있는지. 고칠 수 있으면 그 사실을 `approve` 설명에 적는다.
5. Claude의 `user_message_uuids`가 `uuid`를 준 메시지에 붙는지. 안 붙으면 7절의 대비 규칙이 맞는지.
6. 연 일에서 `.claude/settings.json`과 `.mcp.json` 쓰기가 거절되는지.
7. `NotebookEdit`과 `Skill`을 `tools`에 넣어도 시작되는지. 긴 도구 결과를 다시 읽을 수 있는지.
8. Claude 앱과 ChatGPT 앱이 부모일 때 로그인과 동작이 같은지.

## 13. 남은 위험

- 허용한 Codex 명령은 샌드박스 밖에서 돌아 인터넷과 모든 폴더에 닿는다. 웹 페이지를 읽는 명령을 허용하면 웹 글과 셸이 한 일꾼에게 함께 들어간다. 코드로는 막지 않고 도구 설명으로 안내한다.
- Codex 일꾼에게 `%USERPROFILE%\.agents\skills`의 개인 스킬이 보인다(실측). 끄는 방법을 찾지 못했다. 지금도 같다.
- 이 저장소를 Codex나 Claude에게 맡기면 `dist`와 `node_modules`를 고칠 수 있다. 그 코드는 다음 실행기가 샌드박스 밖에서 돌린다. 지금도 같다. 린만 막혀 있다.
- 신뢰된 프로젝트의 `.codex/config.toml`에 든 MCP 서버와 훅을 끄는 방법은 확인하지 못했다.
- 실행기만 강제로 죽으면 CLI와 자식이 잠시 남을 수 있다.
- 파일 도구로 고친 것만 `edited`에 남는다. 셸로 고친 것은 나오지 않는다.

## 14. 하루가 정할 것

답이 없으면 괄호 안의 값으로 구현한다.

1. 지휘자가 Codex의 인터넷 명령을 허용해도 되는가. (패키지 설치 같은 것은 지휘자가 판단하고, 웹 페이지를 읽는 명령은 거절하라고 도구 설명에 적는다.)
2. Claude가 답변한 뒤에도 남아 있는 백그라운드 명령을 몇 분 기다릴 것인가. (10분 뒤 끈다.)
