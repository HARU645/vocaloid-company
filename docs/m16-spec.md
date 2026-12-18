# M16 명세: 도는 일의 최근 활동 보기

2026-12-18 하루 승인(Paseo 기능 검토 #2, 카드 선택, "응 바로 해보자"). 이 문서는 구현과 테스트가 기대는 동작만 적는다.

## 배경

- 지금 `status`의 `progress`에는 마지막 도구 이름(`last_tool`), 호출 수, 마지막 활동 시각만 있다. Codex는 도구 이름 대신 `commandExecution` 같은 항목 종류만 보인다. 지휘자가 "지금 무엇을 하는지"를 알려면 `result`를 기다리거나 하루가 PC에서 기록을 열어야 한다.
- Paseo의 `get_agent_activity`처럼 최근 몇 단계를 짧게 보여 준다. 기다리는 도구(`wait`, `gather`, `updates`)에는 넣지 않는다. 기다리는 동안 토큰을 더 쓰지 않기 위해서다.

## 실측 (2026-12-18, 하루 PC의 작업 기록 182개)

| 일꾼 | 도구 호출과 인자 | 모델의 글 |
| --- | --- | --- |
| 린(agy 1.5.32, 34개) | `step_update`의 `step_type: "tool"`, `tool_name`, `tool_info.parameters`. 인자 이름은 `CommandLine`(run_command), `Path`(read_file, write_file, edit_file), `Action`·`TaskId`(manage_task). 같은 `step_index`가 `ACTIVE`와 `DONE`으로 두 번 이상 나온다 | `step_type: "agent_response"`의 `text_delta`가 조각으로 온다. 한 단계의 조각을 이으면 그 단계의 글이다. 도구만 부르는 단계에는 `text_delta`가 없다 |
| Codex(79개) | `item/started`의 `commandExecution`에 `command`(셸 포장 포함, 예: `"…\pwsh.exe" -Command "…"`)와 `commandActions[].command`(포장을 벗긴 명령). `fileChange`에 `changes[].path`. `imageView`에 `path` | `item/completed`의 `agentMessage`. `phase`가 `commentary`면 중간 글, `final_answer`면 최종 답변 |
| Claude(63개) | `assistant` 메시지의 `tool_use` 블록 `name`과 `input`. `Bash`·`PowerShell`은 `command`, `Read`·`Write`는 `file_path`, `NotebookEdit`는 `notebook_path`, `WebFetch`는 `url`, `Agent`는 `description`, `Skill`은 `skill` | `assistant` 메시지의 `text` 블록. 하위 에이전트 메시지는 `parent_tool_use_id`가 null이 아니다 |

`read_url`(린의 웹 읽기)은 기록에 없어 인자 이름을 모른다. 아래 "고르지 못하면" 규칙으로 처리한다.

## 범위

- 바꾸는 곳: `Progress`의 선택 칸 두 개(`src/engine/types.ts`), 공통 도우미 `src/engine/local/activity.ts`, 세 드라이버의 이벤트 해석(`agy/protocol.ts`, `codex/turn-events.ts`, `claude/turn-events.ts`), `status` 도구 출력과 설명.
- 하지 않는 것: `wait`, `gather`, `updates`, 알림에 넣기. 명령의 출력 보기. 지난 턴의 활동 보관. `gemini-api` 일꾼(도구를 쓰지 않는다).

## 데이터

```ts
interface Step {
  tool: string;          // CLI가 준 도구 이름. Codex는 항목 종류(commandExecution 등)
  target: string | null; // 무엇에 대해. 아래 규칙으로 고르고 120자로 줄인다
  at: string;            // 이 단계를 처음 본 시각(ISO)
}
interface Progress {
  // 기존 칸 그대로
  recent?: Step[];         // 이 턴의 최근 도구 호출. 오래된 것부터, 최대 5개
  message?: string | null; // 모델이 이 턴에 마지막으로 쓴 글. 300자로 줄인다
}
```

- 줄이기(`clip`): 연속한 공백 문자(줄바꿈 포함)를 공백 하나로 바꾸고 앞뒤 공백을 뗀다. 그 뒤 길이가 상한을 넘으면 앞에서 `상한 - 1`자를 남기고 `…`를 붙인다. 결과가 빈 문자열이면 `null`이다.
- `recent`에 넣는 단계는 도구 호출 하나당 한 번이다. 같은 호출이 시작과 끝으로 두 번 나와도 처음 본 때 한 번만 넣는다. 6번째가 들어오면 가장 오래된 것이 빠진다.
- `recent`와 `message`는 턴마다 새로 시작한다. 드라이버가 턴마다 새 기록을 만들기 때문이다.
- 진행 상황을 넘길 때마다 `recent`는 새 배열이다. 앞서 넘긴 배열을 고치지 않는다.
- `tool_calls`와 `last_tool`의 기존 의미는 바꾸지 않는다.

## 드라이버별 고르기

### 린(agy)

- 단계: `step_type`이 `tool`이고 아직 본 적 없는 `step_index`일 때 넣는다. `tool`은 `tool_name`(없으면 `tool_info.name`, 그것도 없으면 `"tool"`)이다.
- target: `tool_info.parameters`에서 `CommandLine`, `Path`, `AbsolutePath`, `Url`, `Query` 순으로 처음 있는 문자열 값. 없으면 "고르지 못하면" 규칙.
- message: `step_type`이 `agent_response`이고 `text_delta`가 문자열이면 그 `step_index`의 글에 잇는다. 다른 `step_index`의 글이 시작되면 앞 글을 버리고 새로 모은다. `message`는 지금 모으는 글을 줄인 것이다. 글이 없는 `agent_response` 단계는 `message`를 바꾸지 않는다.

### Codex

- 단계: `item/started`이고 기존 도구 판정(`commandExecution`, `fileChange`, `webSearch`, `imageView`, `…ToolCall`)에 맞을 때 넣는다. 하위 에이전트 스레드의 항목도 넣는다(기존 `tool_calls`와 같다). `tool`은 `item.type`이다.
- target:
  - `commandExecution`: `commandActions[].command` 중 빈 값이 아닌 것을 ` && `로 이은 것. 없으면 `command`.
  - `fileChange`: `changes[].path`를 `, `로 이은 것.
  - `imageView`: `path`. `webSearch`: `query`.
  - 그 밖: "고르지 못하면" 규칙.
- message: `item/completed`이고 우리 스레드(`threadId`가 턴의 스레드)의 `agentMessage`이며 `phase`가 `final_answer`가 아닐 때 `text`를 줄인 것.

### Claude

- 단계: `assistant` 메시지의 `tool_use` 블록마다 넣는다. 하위 에이전트의 호출도 넣는다(기존 `tool_calls`와 같다). `tool`은 `name`이다.
- target: `input`에서 `command`, `file_path`, `notebook_path`, `path`, `url`, `query`, `pattern`, `description`, `skill` 순으로 처음 있는 문자열 값. 없으면 "고르지 못하면" 규칙.
- message: `parent_tool_use_id`가 null인 `assistant` 메시지에 `text` 블록이 있으면, 그 메시지의 마지막 `text` 블록을 줄인 것. 하위 에이전트의 글은 넣지 않는다.

### 고르지 못하면

인자 객체에서 키 순서대로 처음 나오는 문자열 값을 쓴다. 문자열 값이 없거나 인자가 객체가 아니면 `null`이다.

## `status` 출력

`progress`에 두 칸을 더한다.

```json
"recent": [{ "tool": "run_command", "target": "npm test", "at": "2026-12-18T02:30:01.000Z" }],
"message": "테스트를 돌려 실패한 곳을 확인하겠습니다."
```

- 드라이버가 채우지 않았거나 M16 이전 작업이면 `recent`와 `message`는 `null`이다. 채우는 드라이버가 아직 아무것도 못 봤으면 `recent`는 `[]`, `message`는 `null`이다.
- 끝난 일에도 마지막 턴의 값이 그대로 보인다. 턴이 끝나면 `message`는 최종 답변의 앞부분일 수 있다.
- `wait`, `gather`, `updates`의 출력은 바꾸지 않는다.

## 테스트가 기대는 이름

- `src/engine/local/activity.ts`: `clip(text: string, max: number): string | null`, `addStep(recent: Step[] | undefined, step: Step): Step[]`(새 배열, 최대 5개), `pickTarget(args: unknown, keys: readonly string[]): string | null`(키 순서대로 고르고, 없으면 "고르지 못하면" 규칙, 120자로 줄임), 상수 `RECENT_STEPS = 5`, `TARGET_CHARS = 120`, `MESSAGE_CHARS = 300`. `Step`은 `src/engine/types.ts`에서 내보낸다.
- 린: `new AgyOutput(now)`의 `push(line)` 뒤 `progress`(`agy/protocol.ts`).
- Codex: `new TurnEvents(threadId, now)`의 `accept(method, params)` 뒤 `progress`(`codex/turn-events.ts`). `progress`는 바뀔 때마다 새 객체다(기존 동작).
- Claude: `new TurnEvents(now)`의 `accept(message)` 뒤 `progress`(`claude/turn-events.ts`).
- `status` 도구: 기존 `test/m14-status.test.ts`처럼 가짜 엔진의 `JobStatus.progress`에 칸을 넣고 출력을 본다.

## 완료 기준

- `npm run check` 통과(Ubuntu, Windows CI).
- 테스트는 구현하지 않은 에이전트가 이 명세만 보고 쓴다.
- 배포 뒤 하루 PC에서 린, Codex, Claude에게 짧은 일을 하나씩 맡기고 도는 중 `status`에 `recent`와 `message`가 나오는지 본다.
