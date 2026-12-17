# M11 명세: 유튜브 영상 분석 일꾼

2026-12-17 하루 결정. 유튜브 분석은 동기 도구가 아니라 새 일꾼으로 넣는다. `assign`으로 맡기고 `wait`, `result`로 받는다. 긴 영상 분석은 1분을 넘기기 쉬워 ChatGPT의 도구 제한(60초)에 걸리기 때문이다. 기다리기, 후속 질문(`steer`), 사용량 집계(`usage`)를 있는 도구로 그대로 쓴다.

## 범위

- 공급자 `gemini-api` 하나를 엔진 드라이버로 더한다. 드라이버는 CLI 대신 Gemini Interactions API(`v1beta/interactions`)를 HTTPS로 부른다.
- 셸, 파일 읽기와 쓰기, 웹 읽기 도구가 없다. 영상과 지시문만 Google에 보낸다. 절대 선과 부딪히지 않는다.
- 하지 않는 것: 비공개·일부 공개 영상, 내 PC의 영상 파일 올리기, 영상 일부 자르기(`start_offset`), 결과를 파일로 저장하기.

## 입력

- `assign`의 `provider: "gemini-api"`(또는 이 공급자를 쓰는 역할)과 `prompt`. prompt 안의 유튜브 주소를 드라이버가 찾아 영상으로 붙인다.
- 알아보는 주소: `youtube.com/watch?v=ID`, `youtu.be/ID`, `youtube.com/shorts/ID`, `youtube.com/live/ID`, `m.`·`www.`·`music.` 접두. ID는 영문자, 숫자, `-`, `_`로 된 11자다. 붙일 때는 `https://www.youtube.com/watch?v=ID`로 바꾼다. 같은 ID는 한 번만 붙인다.
- 한 턴에 최대 10개다(Gemini 2.5 이후 한도). 넘으면 API를 부르지 않고 실패로 돌려주며, 나눠 맡기라고 안내한다.
- 주소가 없어도 실패가 아니다. 앞 턴의 영상에 대한 후속 질문이거나 글만 묻는 일이다.
- `cwd`는 쓰지 않는다. 지휘자는 아는 아무 폴더나 넣는다. 드라이버의 작업 폴더 검사는 늘 통과한다.
- `network.domains`나 `approve`로 폴더·도메인을 열면 거절한다. 이 일꾼은 그것을 쓸 수 없다고 안내한다.
- `mode`는 `api` 하나다. 생략하면 `api`. 다른 값은 거절한다.
- `model`을 생략하면 `gemini-4-hydrogen`(처음 설계는 `gemini-3.8-flash`, `docs/decisions.md` M11). `thinking`은 `minimal`, `low`, `medium`, `high` 중 하나이고 `generation_config.thinking_level`로 넘긴다. 생략하면 보내지 않는다. 다른 값은 턴을 실패로 돌려준다.
- 역할의 기본 지시문(`systemPrompt`)은 `system_instruction`으로 넘긴다.

## API 호출

- 키: 환경 변수 `GEMINI_API_KEY`. 없으면 `<VOCALOID_HOME>\gemini-api-key.txt`의 첫 줄(앞뒤 공백 제거). 둘 다 없으면 `check()`가 키를 두는 방법을 담은 이유로 실패한다. 키는 `x-goog-api-key` 헤더로만 보내고, 주소, 오류 메시지, 이벤트 기록에 남기지 않는다. 일꾼 CLI에는 `GEMINI_*` 환경 변수가 넘어가지 않는다(`INHERITED_ENV`).
- 요청: `POST https://generativelanguage.googleapis.com/v1beta/interactions`, 본문은 `model`, `input`(글 하나와 영상 여럿), `background: true`, `store: true`, 있으면 `previous_interaction_id`, `system_instruction`, `generation_config`.
- 영상 항목: `{"type":"video","uri":"https://www.youtube.com/watch?v=ID","processing":"static"}`. 1초마다 한 장면과 소리를 모두 넣는다. 처음에는 agentic이었으나 실측에서 영상을 보지 않고 답해 바꿨다(`docs/decisions.md` M11). 실측에서 149초 영상이 13,567토큰(초당 약 90)이었으므로 1M 문맥 모델로 약 3시간까지 다룬다.
- 대화 잇기: 받은 `id`를 `conversationId`로 남긴다(`onConversation`). 다음 턴은 `previous_interaction_id`로 잇는다. 서버가 영상 맥락을 들고 있으므로 영상을 다시 보내지 않는다.
- 기다리기: `GET .../interactions/{id}`를 5초마다 부른다. `status`가 `in_progress`가 아니면 멈춘다. 부를 때마다 `onProgress`로 활동 시각을 남긴다(`lastTool: "gemini-api"`).
- 중단: `signal`이 끊기면 `POST .../interactions/{id}/cancel`을 한 번 보내고(실패는 무시) `cancelled`로 끝낸다.
- 일시적인 오류(네트워크 오류, 500대 응답)는 기다리는 중의 `GET`에서만 세 번까지 다시 부른다. 만드는 `POST`는 다시 보내지 않는다. 같은 일을 두 번 시켜 한도를 쓰기 때문이다.

## 결과

- `completed`: `steps` 중 `type: "model_output"`의 `content`에서 `type: "text"`인 `text`를 순서대로 빈 줄로 이어 답으로 준다. 글이 하나도 없으면 실패로 다룬다.
- `failed`, `cancelled`(우리가 끊지 않은 것), `incomplete`, `requires_action`, `requires_continuation`: 실패. `errors[].message`를 함께 적는다.
- HTTP 오류는 원인과 다음 할 일을 한 문장씩 적는다.
  - 429: 무료 한도(하루 요청 수 또는 영상 8시간)를 넘었을 수 있다. 시간을 두고 다시 하거나 다른 모델을 고르라고 안내한다.
  - 401, 403: 키가 틀렸거나 막혔다. 옛 standard 키는 2026년 9월부터 거절되므로 AI Studio에서 새 키를 만들어 키 위치에 넣으라고 안내한다.
  - 400: API의 오류 메시지를 붙이고, 비공개·일부 공개 영상은 볼 수 없다고 안내한다.
  - 404(모델): 모델 이름을 확인하라고 안내한다.
- 끝난 상태의 `errors[].code`가 `UNAVAILABLE`이면 모델이 붐빈 것이다. 영상 탓이 아니므로 잠시 뒤 다시 시키거나 다른 model을 쓰라고 안내한다.
- `refusals`와 `edited`는 늘 비어 있다.

## 사용량

- 끝난 interaction마다 `onRaw`로 한 줄 `{"gemini_api_usage": <usage>}`를 남긴다. 중단·실패로 받은 usage가 있으면 그것도 남긴다.
- `usageReader`: `cacheRead = total_cached_tokens`, `input = total_input_tokens - total_cached_tokens + total_tool_use_tokens`, `output = total_output_tokens + total_thought_tokens`, `cacheWrite = 0`. 없는 칸은 0이다. 다른 줄은 무시한다.

## 드라이버 인터페이스

| 항목 | 값 |
| --- | --- |
| `provider` | `gemini-api` |
| `liveSteer` | false. `steer`는 턴이 끝난 뒤 같은 대화의 다음 턴이 된다 |
| `check()` | 키가 있으면 `{ ok: true, version: "v1beta" }` |
| `checkMode` | 위 `mode` 규칙 |
| `checkWorkspace` | 늘 null |
| `checkGrants` | 폴더나 도메인이 하나라도 있으면 이유를 돌려준다 |
| `requestApproval`, `onSteerable` | 부르지 않는다 |

드라이버는 `src/engine/local/gemini-api/` 아래에 둔다. 테스트가 쓰는 모양은 다음과 같다.

- `src/engine/local/gemini-api/driver.ts`: `export const GEMINI_API_PROVIDER = "gemini-api"`, `export class GeminiApiDriver implements WorkerDriver`. 생성자는 `(companyHome: string, options?: { fetch?: typeof fetch; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; env?: NodeJS.ProcessEnv })`. `sleep`은 signal이 끊기면 바로 끝난다(던지지 않는다).
- `src/engine/local/gemini-api/videos.ts`: `export function findYoutubeVideos(text: string): string[]`. 찾은 순서대로, 중복 없이, `https://www.youtube.com/watch?v=ID` 모양으로 돌려준다.
 공통 코드에는 `drivers.ts`의 목록 한 줄만 더한다. HTTP 호출은 주입할 수 있게 해(`fetch`와 대기 함수) 테스트가 진짜 API 없이 돈다.

## 지휘자 안내

- 서버 안내문에 한 문장을 더한다: 유튜브 영상은 `gemini-api`(역할 `video-analyst`)에 주소를 prompt에 넣어 맡기고, 이 일꾼은 cwd를 쓰지 않는다.
- `roles.example/video-analyst.md`를 더한다.

## 완료 기준

1. `npm run check`가 통과한다. 테스트는 구현하지 않은 에이전트가 이 명세만 보고 쓴다.
2. 하루의 PC에서 진짜 키로: 공개 영상 하나를 요약하고, 같은 작업에 `steer`로 후속 질문해 영상을 다시 보내지 않고 답을 받는다. `usage`에 `gemini-api`가 나온다.
3. 영상 두 개를 한 번에 비교하는 일, 중단, 비공개 영상의 오류 문구를 한 번씩 본다.
