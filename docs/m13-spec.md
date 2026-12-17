# M13 명세: Gemini API 한도 대응과 실패한 작업 복구

2026-12-17 하루 승인("진행해"). 원인 분석과 설계는 Claude Doc "Gemini API 장애 원인 분석과 복구 설계"(https://claude.ai/artifact/TkSkUx6iMfqaM74YCb23br)에 있다. 이 문서는 구현과 테스트가 기대는 동작만 적는다. M11 명세(`docs/m11-spec.md`)와 다른 곳은 이 문서가 이긴다.

## 배경

- 2026-12-17 22:23 KST에 맡긴 영상 분석이 21분 동안 `in_progress`였다가 "Rate limit exceeded … 5 requests per minute"로 실패했다. 한도 오류가 HTTP 429가 아니라 `status: failed`인 interaction의 `errors`로 왔다.
- 같은 작업에 `steer`하자 실패한 interaction을 `previous_interaction_id`로 보내 400으로 거절됐다. 새 `assign`도 9초 만에 같은 한도 오류로 실패했다.
- 두 오류 모두 "공개 영상인지 확인하라"는, 원인과 무관한 안내가 붙었다.
- 무료 등급 한도(AI Studio 화면 기준): gemini-4-hydrogen 분당 5회, 하루 20회. interaction 하나가 하루 한도를 2~3회 쓴다. 한도는 프로젝트와 model 단위다. 하루 한도는 태평양 시간 자정(12월 기준 한국 시간 오후 5시)에 초기화된다.

## 범위

- 바꾸는 곳: `src/engine/local/gemini-api/` 안, `Progress`와 `TokenUsage`의 선택 칸(`src/engine/types.ts`), `state.json`의 최근 오류(`runner.ts`), `status`·`usage` 도구 출력, `video-analyst` 역할과 서버 안내문 한 문장.
- 하지 않는 것: 유료 등급이나 다른 model로 스스로 바꾸기, 전용 `retry` 도구, `JobState`에 값 더하기, 작업 완료 알림(다음 마일스톤).

## 오류 분류

HTTP 오류 응답과 실패한 interaction을 같은 함수(`gemini-api/errors.ts`)가 분류한다. 위에서부터 처음 맞는 줄을 쓴다. "글"은 HTTP면 `error.message`, `error.status`, `error.details`를, interaction이면 `errors[].message`와 `errors[].code`를 합친 것이다.

| 순서 | 조건 | 종류 | 다시 만들 수 있는 횟수 |
| --- | --- | --- | --- |
| 1 | HTTP 401, 403 | `key` | 0 |
| 2 | HTTP 404 | `not_found` | 0 |
| 3 | HTTP 429이거나 글에 `RESOURCE_EXHAUSTED`, `rate limit`, `quota`(대소문자 무시)가 있고, 글에 `per day`, `perday`, `daily`가 있음 | `daily_limit` | 0 |
| 4 | 3과 같은 한도 신호이고 글에 `token`이 있음 | `token_limit` | 1 |
| 5 | 3과 같은 한도 신호 | `minute_limit` | 3 |
| 6 | HTTP 503이거나 글에 `UNAVAILABLE`, `overloaded`, `high demand` | `busy` | 3 |
| 7 | HTTP 500 이상, 네트워크 오류, 읽을 수 없는 응답, 작업 ID 없는 응답, 글에 `INTERNAL`이나 `problem processing your request` | `transient` | 1 |
| 8 | 그 밖(모르는 오류 포함) | `bad_request` | 0 |
| - | `in_progress`가 45분을 넘음 | `too_long` | 0 |

- 대기 시간 힌트: HTTP `error.details[]` 안의 `retryDelay`(`"37s"`, `"1.5s"`)를 먼저 쓰고, 없으면 메시지의 `retry in 37.5s`를 쓴다.
- 오류 문구는 원인 한 문장과 다음 할 일 한 문장이다. 키는 `***`로 가린다.
  - 영상 공개 여부 안내는 `bad_request`이고 API 메시지에 `video`, `youtube`, `private`, `unlisted` 중 하나가 있을 때만 붙인다. 다른 종류에는 붙이지 않는다.
  - `daily_limit`은 다시 만들지 않고, 다음 초기화 시각(태평양 시간 자정)을 한국 시간으로 적는다. 예: `한국 시간 12월 18일 17:00`.
  - `minute_limit`, `busy`, `token_limit`, `transient`이 다시 만들다 끝나면 몇 번 다시 만들었는지 적는다.
  - steer로 다시 시키라는 안내는 아래 "실패한 작업 복구" 덕분에 실제로 된다.

## 다시 만들기

- 실패한 interaction은 이을 수 없으므로 같은 요청 본문으로 새 interaction을 만든다. 앞 interaction이 끝났거나 우리가 cancel을 보낸 뒤에만 만든다.
- 대기 시간: 대기 시간 힌트가 있으면 그 값 그대로. 없으면 `30초 × 2^(다시 만든 횟수)`, 최대 5분, 여기에 ±20% 무작위(`random()`이 0이면 -20%, 0.5면 그대로). 첫 재시도는 24~36초, 둘째는 48~72초, 셋째는 96~144초다.
- 상한: 한 턴에서 다시 만들기는 종류별 횟수와 3회 중 작은 값까지. 다음 대기 시간을 더하면 기다린 합이 10분을 넘을 때도 멈춘다. 멈추면 `failed`다.
- 기다리는 GET(상태 조회)은 `transient`와 `busy`일 때 2초 간격으로 3번까지 다시 부른다(M11에서 있던 것). 그래도 실패하면 그 interaction에 cancel을 보내고, 위 규칙대로 다시 만든다.
- 다른 model이나 유료 등급으로 바꾸지 않는다. 같은 키, 같은 model, 같은 본문이다.

## model별 차례와 쉬는 시각

- 같은 회사 폴더(`VOCALOID_HOME`)와 같은 model의 gemini-api 턴은 한 번에 하나만 돈다. 잠금은 작업 잠금과 같은 `acquireLock`이고 이름은 `vc-gemini-api-<회사 폴더 해시 8자>-<model>`이다. 기다리는 동안 2초마다 다시 잡아 보고 `phase`는 `queued`다. 다른 model은 함께 돈다.
- 다시 만들기로 정하면 `<VOCALOID_HOME>/gemini-api/cooldown/<model>.json`에 `{ "until": ISO 시각 }`을 남긴다(이미 더 늦은 시각이면 그대로). 만들기 전에 이 시각이 미래면 그때까지 한 번 기다린다. 다른 작업이 남긴 시각도 같다. 이 턴에서 다시 만든 적이 없으면 `phase: queued`, 있으면 `retrying`이다.
- 중단(`signal`)이 오면 잠금, 쉬는 시각, 폴링 대기 어디서든 곧바로 `cancelled`로 끝나고 새 interaction을 만들지 않는다.

## 폴링과 긴 interaction

- 만든 뒤 1분 동안은 5초마다, 그 뒤는 15초마다 상태를 묻는다.
- `in_progress`가 45분을 넘으면 cancel을 보내고 `too_long`으로 실패한다. 다시 만들지 않는다.

## 실패한 작업 복구

- 드라이버가 돌려주는 `conversationId`는 `completed`인 interaction의 ID뿐이다. 실패·중단·한도에 걸린 interaction의 ID는 `onConversation`으로도 알리지 않는다. 실패하면 받은 `conversationId`(앞의 완료된 대화, 없으면 null)를 그대로 돌려준다.
- 답을 받지 못한 요청은 `<VOCALOID_HOME>/gemini-api/pending/<작업 ID>.json`에 `{ "prompt": 글 }`로 둔다. 턴이 API를 부르기 전에 쓰고, 완료된 interaction을 받았거나 중단되면 지운다.
- 다음 턴은 남은 요청이 있으면 `남은 요청 + 빈 줄 + 새 지시`를 prompt로 보내고, 영상도 이 합친 글에서 다시 찾는다. `previous_interaction_id`는 받은 `conversationId`(완료된 것)이고 없으면 보내지 않는다.
- 결과: 첫 턴이 실패한 작업에 "다시 해 줘"를 steer하면 같은 작업 ID로 원래 영상과 지시를 새로 보낸다. 완료 뒤의 후속 질문은 지금처럼 영상을 다시 보내지 않는다.

## 기록과 진단

- `events.jsonl`(`onRaw`)에 다음 줄을 남긴다. 키는 가린다.
  - 만들기 요청마다 `{"gemini_api_request": {"at", "model", "retry"}}`.
  - 실패마다 `{"gemini_api_error": {"at", "kind", "http_status", "interaction_status", "raw"}}`. `raw`는 HTTP 응답 본문(JSON이면 그대로) 또는 `{status, errors}`.
  - 끝난 interaction의 사용량 줄은 M11 그대로.
- `usageReader`는 `gemini_api_request` 줄을 `{input:0, cacheRead:0, cacheWrite:0, output:0, requests:1}`로 센다. `usage` 도구의 그룹 `usage`에 `requests`가 생긴다(세는 공급자만).
- `Progress`에 선택 칸을 더한다. gemini-api는 모두 채운다.

| 칸 | 뜻 |
| --- | --- |
| `phase` | `queued`, `running`(만드는 중), `waiting_api`(interaction이 도는 중), `retrying` |
| `requests` | 이 턴의 만들기 요청 수. 상태 조회는 세지 않는다 |
| `retries`, `retryReason` | 이 턴에 다시 만든 횟수와 마지막 이유(오류 종류) |
| `lastHttpStatus`, `lastOkAt` | 마지막 HTTP 상태, 마지막 2xx 시각(상태 조회 포함) |
| `nextRetryAt`, `waitedMs` | 쉬는 중이면 끝나는 시각, 이 턴에 쉰 시간의 합 |

- `lastActivityAt`은 interaction이 만들어졌을 때와 `in_progress`를 벗어났을 때만 바뀐다. 상태 조회만으로는 바뀌지 않는다.
- `status` 도구의 `progress`에 `phase`, `requests`, `retries`, `retry_reason`, `last_http_status`, `last_ok_at`, `next_retry_at`, `waited_s`가 생긴다. 채우지 않는 공급자는 null이다.
- `state.json`의 `errors`에 턴 오류를 `{at, message}`로 최근 5개까지 남긴다. 다음 턴이 `error`를 덮어써도 남는다.

## 드라이버 생성자

`new GeminiApiDriver(companyHome, { fetch?, sleep?, env?, now?, random? })`. `now`는 밀리초 시계(기본 `Date.now`), `random`은 0 이상 1 미만(기본 `Math.random`). 폴링 간격, 45분, 쉬는 시각 판단, 오류 문구의 초기화 시각이 `now`를 쓴다. `sleep`은 M11 그대로다.

## 완료 기준

1. `npm run check` 통과. 테스트는 구현하지 않은 에이전트가 이 명세만 보고 쓴다. M11 테스트 중 이 명세로 바뀐 동작은 고친다.
2. 하루 PC에서 짧은 공개 영상 하나로 완료와 후속 질문을 본다. `status`의 `phase`, `requests`와 `usage`의 `requests`가 나온다.
3. 한도를 일부러 넘기는 시험은 하지 않는다. 실제로 걸리면 `events.jsonl`의 `gemini_api_error` 원문으로 분류 표를 확인한다.
