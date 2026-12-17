# M10 명세: 앱별 대기 상한과 일꾼 사용량

2026-12-17 작성. 하루의 요청 두 가지를 한 마일스톤으로 묶는다.

1. 긴 일을 기다릴 때 `wait`·`gather`가 45초마다 돌아와 지휘자가 다시 부르는 비용을 줄인다.
2. 일꾼의 토큰 사용량을 회사 도구로 본다. 지금까지 사용량 집계에서 린이 빠졌다.

## 1. 앱별 대기 상한

### 근거

| 지휘자가 쓰는 앱 | 도구 호출 제한 | 출처 |
| --- | --- | --- |
| claude.ai, Claude Desktop | 240초 | claude.com/docs/connectors/building의 한도 표 |
| Claude Code | `MCP_TOOL_TIMEOUT`, 기본 약 28시간. HTTP 연결은 응답 없이 5분이면 끊음 | code.claude.com/docs/en/mcp |
| ChatGPT | 60초에서 끊겼다는 보고(408, "Waited 60.0 seconds") | OpenAI 커뮤니티 글(2025-07). 공식 문서에는 값이 없다 |
| Codex(지휘자로 쓸 때) | `tool_timeout_sec` 기본 60초 | OpenAI 문서 |

진행 알림(progress)은 claude.ai의 제한을 늘리지 않는다는 보고가 있다. 그래서 알림은 보내지 않고 상한만 앱별로 나눈다.

응답을 줄이는 방법도 봤다. 시간이 다 된 `wait`의 응답은 200토큰이 안 된다. 비용의 대부분은 지휘자가 다시 부를 때마다 대화 전체를 읽는 것이다. 그래서 부르는 횟수를 줄인다.

### 동작

- 도구를 부른 클라이언트의 이름(MCP `clientInfo.name`)을 읽는다.
  - 2026-07-28 판의 요청은 요청마다 `_meta`에 클라이언트 정보가 실린다. 도구 콜백의 `ctx.mcpReq.envelope`에서 읽는다.
  - 2025년 판 연결(stdio 등)은 `initialize` 때 받은 값을 `server.server.getClientVersion()`으로 읽는다.
  - 둘 다 없으면 이름을 모르는 것으로 본다.
- 이름에 `claude` 또는 `anthropic`이 들어 있으면(대소문자 무시) 상한은 200초다. 240초 제한에 여유를 둔 값이다.
- 그 밖과 이름을 모를 때의 상한은 지금처럼 `VOCALOID_WAIT_MAX_SECONDS`, 없으면 45초다.
- `timeout_seconds`를 넣으면 그 값과 상한 중 작은 값을 쓴다. 생략하면 상한까지 기다린다. 응답의 `timeout_seconds`는 실제로 쓴 값이다(지금과 같다).
- `wait`와 `gather`가 같은 규칙을 쓴다.
- 도구 설명의 상한 문구는 "Claude 앱은 최대 200초, 그 밖은 최대 45초"처럼 두 값을 함께 적는다. 도구 목록은 클라이언트를 알기 전에 만들어질 수 있다.

### 코드 자리

- 상한을 정하는 순수 함수 하나: `src/mcp/wait-limit.ts`
  ```ts
  export const CLAUDE_WAIT_MAX_SECONDS = 200;
  /** clientName은 MCP clientInfo.name. 모르면 undefined */
  export function waitMaxSecondsFor(clientName: string | undefined, defaultMaxSeconds: number): number;
  ```
- 도구 콜백에서 클라이언트 이름을 읽는 함수도 같은 파일에 둔다. SDK의 형식에 맞춰 engineer가 정한다.
- `ToolContext.waitMaxSeconds`는 "이름을 모를 때의 상한"으로 뜻을 유지한다. `ServerOptions.waitMaxSeconds`를 주면(테스트) 모든 클라이언트에 그 값을 쓴다. 기존 테스트가 이 값으로 시간을 줄이기 때문이다.

## 2. 일꾼 사용량

### 근거(실측, 2026-12-17)

세 CLI 모두 사용량을 출력에 남긴다. 실행기는 CLI 출력 원문을 작업 폴더의 `events.jsonl`에 한 줄씩 적는다(`runner.ts`의 `onRaw`). 지금 PC의 기록으로 지난 일까지 셀 수 있다.

| 공급자 | 줄 | 값 |
| --- | --- | --- |
| gemini(agy) | `{"event":"step_update","step_update":{...,"usage":{...}}}` | 모델 호출 한 번의 `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens`, `total_tokens`. 이 줄들만 더한다. `result.usage`는 대화의 누계라 쓰지 않는다(리뷰에서 발견, 이 PC의 린 기록 33건에서 step 합의 누적이 result와 같았다). `total = input + output`이다. 캐시 읽기는 input에 들어 있지 않다 |
| codex | `{"method":"thread/tokenUsage/updated","params":{"threadId":...,"tokenUsage":{"total":{...},"last":{...}}}}` | `total`은 대화(thread)의 누계다. app-server는 `thread/resume` 직후와 중단된 턴에서 직전 알림을 그대로 다시 보낸다(리뷰에서 발견, 2턴 이상인 일 11건 모두). 그래서 `last`를 더하지 않고, 같은 threadId의 앞 `total`과의 차이를 센다. 차이가 0이면 null, 앞 값보다 작으면(새 대화) 그 `total`을 그대로 센다. `inputTokens`는 `cachedInputTokens`를 포함한다. `cacheWriteInputTokens`는 cacheWrite, `outputTokens`는 output(`reasoningOutputTokens` 포함으로 본다) |
| claude | `{"type":"result",...,"modelUsage":{...},"model_usage_since_last_result":{"<모델>":{...}}}` | `modelUsage`는 세션 누계다(결과가 여러 번인 기록 15건에서 확인). 증가분은 `model_usage_since_last_result`이고, 모델별 `inputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `outputTokens`를 모두 더한다. `inputTokens`는 캐시 읽기를 포함하지 않는다. 최상위 `usage`는 주 모델 하나의 값이라 쓰지 않는다 |

시험용 기록은 `test/fixtures/m10-usage/{agy,codex,claude}.jsonl`에 있다. 실제 기록에서 사용량 줄을 골라 긴 문자열만 "(생략)"으로 바꿨다. 각 파일 끝에 JSON이 아닌 줄이 하나 있다.

| 파일 | 사용량이 든 줄 | 합계(input / cacheRead / cacheWrite / output) |
| --- | --- | --- |
| agy.jsonl | step_update의 usage 22줄, result 2줄 | step의 usage만 더한다. 합계는 둘째 result의 값과 같다 |
| codex.jsonl | tokenUsage 4줄(앞 3줄은 같은 total) | 합계는 마지막 `total`과 같다. `inputTokens - cachedInputTokens`가 input이다 |
| claude.jsonl | result 4줄 | `model_usage_since_last_result`만 더한다 |

### 동작

- 사용량을 공통 형식 하나로 맞춘다.
  ```ts
  export interface TokenUsage {
    /** 캐시에서 읽지 않은 입력 */
    input: number;
    cacheRead: number;
    cacheWrite: number;
    /** 사고 토큰을 포함한 출력 */
    output: number;
  }
  ```
  공급자마다 캐시를 세는 방식이 달라 합계를 서로 견줄 때 주의한다. 형식을 맞추는 일은 드라이버가 한다.
- 드라이버는 작업 기록 하나를 처음부터 읽을 해석기를 새로 만들어 준다. 해석기는 줄을 차례로 받아 그 줄이 뜻하는 사용량 증가분을 돌려준다. 앞 줄을 기억해야 하는 CLI(codex)가 있어 상태를 가진다. 사용량이 없는 줄은 `null`이다. 깨진 줄에서 던지지 않는다.
  ```ts
  // WorkerDriver에 더한다
  usageReader(): (line: string) => TokenUsage | null;
  ```
  줄 해석 코드는 각 드라이버 폴더의 출력 해석 파일(agy·codex는 `protocol.ts`, claude는 `turn-events.ts` 또는 새 파일)에 두고, `driver.ts`는 부르기만 한다.
- 엔진 인터페이스에 집계를 더한다.
  ```ts
  // Engine에 더한다
  usage(query: UsageQuery): Promise<UsageReport>;

  export interface UsageQuery {
    /** 이 시각 뒤에 만들어졌거나 바뀐 일만 센다 */
    since: Date;
    /** 주면 이 일들만 센다. since보다 먼저 본다 */
    jobIds?: string[];
  }
  export interface UsageReport {
    since: string;
    /** 공급자와 모델별 합계. 모델은 작업 기록의 model이고 없으면 null(기본 모델) */
    groups: { provider: string; model: string | null; jobs: number; usage: TokenUsage }[];
    /** jobIds에 넣었지만 찾지 못한 일 */
    unknown: string[];
  }
  ```
  `LocalEngine`은 작업 폴더를 돌며 `events.jsonl`을 그 공급자의 드라이버로 읽는다. 기록을 읽지 못한 일은 건너뛴다. 공통 코드는 공급자 이름으로 가르지 않는다(AGENTS.md).
- MCP 도구 `usage`(readOnlyHint)를 더한다.
  - 입력: `hours`(기본 24, 최대 720) 또는 `job_ids`(최대 50). 둘 다 주면 `job_ids`를 쓴다.
  - 출력: `since`, `groups`(필드 이름은 snake_case: `cache_read`, `cache_write`), `unknown`.
  - 도구 설명에 "토큰 수다. 구독 한도의 남은 양은 아니다"를 적는다.

## 완료 기준

- 테스트: 상한 규칙(클라이언트 이름별, 요청값과의 최소, `ServerOptions` 우선), 세 드라이버의 `usageReader`(실제 기록에서 뽑은 줄), 엔진 집계(since, job_ids, unknown), `usage` 도구 입력 검증.
- 이 PC의 실제 기록으로 `usage`를 돌려 린의 합계가 step 사용량을 따로 센 값과 맞는다.
- 배포 뒤 claude.ai 연결에서 `wait`의 `timeout_seconds`가 200으로 나오고, ChatGPT에서는 45로 나온다. 하루의 서버 재시작이 필요하므로 병합 뒤에 확인한다.

## 하지 않는 것

- 구독 한도의 남은 양(Gemini `/usage`, Claude 5시간 한도) 읽기. 토큰 수만 센다.
- MCP tasks(2026-07-28 판의 비동기 작업). claude.ai는 지원하지만 ChatGPT는 문서에 없다. 실측이 필요해 다음 후보로 남긴다.
- 진행 알림, 응답 줄이기.

## 결과(2026-12-17)

- 구현은 engineer(Codex gpt-6.3-astra), 테스트는 GPT(gpt-6.3-astra)와 Gemini(gemini-4-neon)가 명세만 보고 따로 썼다(`test/m10.gpt.test.ts` 56개, `test/m10.gemini.test.ts` 75개). 지휘자가 기존 테스트의 가짜 드라이버와 도구 목록을 맞췄다. `npm run check` 통과(1020개).
- 결함 24개를 하나씩 넣어 두 테스트를 돌렸다. 둘 다 23개를 잡았다. 둘 다 놓친 것은 요청별 `_meta` 읽기를 뺀 것인데, SDK가 `getClientVersion()`을 요청마다 채워 동작이 같다.
- 새 코드로 띄운 stdio 서버에 이름 `claude-code`로 붙으면 `wait`의 `timeout_seconds`가 200이었다. 리뷰에서 agy `result`와 codex 알림의 중복 계산이 나와 `usageReader`로 고쳤다(아래).
- 리뷰 3인조(gpt-6.2-sol, claude-sonnet-5-5, gemini-4-hydrogen)가 사용량 중복 계산 2건을 찾았다. agy `result.usage`가 대화 누계였고, codex app-server가 이어 하기와 중단 때 같은 알림을 다시 보냈다. 둘 다 실제 기록으로 확인하고 `usageReader`로 고쳤다. 같은 리뷰의 구조 지적(해석 코드는 `protocol.ts`로)도 반영했다.
- 고친 뒤 테스트는 GPT 62개, Gemini 84개다. 새 codex 해석에 결함 4개를 넣어 봤고 두 테스트 모두 4개를 잡았다. `npm run check` 통과(1035개).
- 남은 확인: 배포 뒤 claude.ai와 ChatGPT에서의 `timeout_seconds`. 리뷰에서 2025년 판 HTTP 연결은 요청마다 서버를 새로 만들어 클라이언트 이름을 잃는다는 지적이 나왔다. 그러면 claude.ai도 45초가 된다. claude.ai가 2026-07-28 판으로 붙으면 문제가 없으므로 배포 뒤 확인하고, 45초가 나오면 User-Agent를 마지막 후보로 더한다.
- 배포 뒤 확인(2026-12-17 07:43 UTC): 서버를 다시 켜고 claude.ai 커넥터로 부른 `wait`의 `timeout_seconds`가 200이었다. claude.ai는 이름을 넘기는 방식으로 붙는다. ChatGPT의 45초는 아직 확인하지 않았다.
