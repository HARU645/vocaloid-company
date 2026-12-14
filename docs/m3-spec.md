# M3 명세: 같은 일 여러 명, 결과 기계적 묶기

2026-12-14 하루 확인. 구현과 테스트는 이 문서를 기준으로 한다. 구현자와 테스트 작성자는 서로 다른 에이전트다. 테스트 작성자는 구현 코드를 보지 않고 이 문서만 보고 쓴다.

## 범위

- 같은 지시를 일꾼 2~5명에게 보내는 도구 `assign_same`.
- 일꾼 답변 끝의 지적 목록을 읽어 같은 위치끼리 묶어 돌려주는 도구 `gather`.
- LLM으로 취합하지 않는다. 묶기는 아래 규칙대로 코드가 한다.
- 이번 범위 밖: 인터넷 권한(M4), 원격 연결(M5), 역할 파일 형식 변경.

## 파일 배치

| 파일 | 내용 |
| --- | --- |
| `src/review/findings.ts` | 형식 지시문, 해석, 경로 정규화, 묶기. 엔진과 MCP를 모르는 순수 함수만 둔다 |
| `src/mcp/gather.ts` | `gather` 도구의 대기와 조립. `waitForJobs`와 같은 `WaitClock`을 쓴다 |
| `src/mcp/server.ts` | 도구 두 개 등록. `SERVER_VERSION`을 `0.3.0`으로 올린다 |

## 1. 일꾼 답변 형식

`assign_same`은 지시문 끝에 `FINDINGS_INSTRUCTION`(export 상수, 한국어)을 붙인다. 지시문과 상수 사이에는 빈 줄 하나(`"\n\n"`)를 둔다. 상수는 일꾼에게 답변 맨 끝에 다음 블록을 쓰라고 지시한다.

````
```findings
[
  {"file": "src/mcp/wait.ts", "line": 40, "severity": "high", "content": "문제 설명"}
]
```
````

- 언어 표시가 정확히 `findings`인 펜스 코드 블록이다.
- 내용은 JSON 배열이다. 문제가 없으면 `[]`이다.
- 항목 필드:

| 필드 | 형식 | 필수 |
| --- | --- | --- |
| `file` | 문자열 또는 null. 작업 폴더 기준 상대 경로 권장 | 아니오 |
| `line` | 1 이상의 정수 또는 null | 아니오 |
| `severity` | `"high"`, `"medium"`, `"low"` 중 하나 | 예 |
| `content` | 빈 문자열이 아닌 문자열 | 예 |

- 모르는 필드는 오류가 아니라 버린다. 일꾼이 `fix` 같은 필드를 덧붙이는 일이 흔하기 때문이다.
- `file`이 빈 문자열이거나 공백뿐이면 null로 본다. `line`이 있는데 `file`이 null이면 `line`도 null로 본다.

## 2. 해석: `parseFindings(text: string): ParseResult`

```ts
type Severity = "high" | "medium" | "low";
interface Finding { file: string | null; line: number | null; severity: Severity; content: string }
type ParseResult = { ok: true; findings: Finding[] } | { ok: false; reason: string };
```

- 답변에서 ```` ```findings ```` 블록을 찾는다. 여러 개면 **마지막** 블록을 쓴다. 일꾼이 형식 예시를 본문에 인용할 수 있기 때문이다.
- 블록 여는 줄은 ```` ```findings ```` 뒤에 공백만 올 수 있다. 닫는 줄은 ```` ``` ````이다. 두 줄 모두 앞에 공백(들여쓰기)이 있어도 받는다. 목록 안에 블록을 들여 쓰는 일꾼이 있기 때문이다. 줄바꿈은 `\n`과 `\r\n` 모두 받는다.
- 여는 줄 뒤 닫는 줄이 나오기 전에 여는 줄이 또 나오면, 앞의 여는 줄은 버리고 새 여는 줄부터 다시 읽는다. 마지막 여는 줄이 닫히지 않으면 `ok: false`다.
- 블록이 없거나, JSON이 아니거나, 배열이 아니거나, 항목 하나라도 위 표를 어기면 `ok: false`다. 일부 항목만 살리지 않는다. `reason`은 한국어 한 문장으로 무엇이 틀렸는지 적는다(어느 항목인지 index 포함).
- 반환하는 `file`은 원문 그대로다(정규화는 묶을 때 한다). `content`는 앞뒤 공백을 자른다.

## 3. 경로 정규화: `normalizePath(file: string, cwd: string | null): string`

같은 파일을 같은 문자열로 만든다. 순서대로:

1. 앞뒤 공백을 자른다.
2. `\`를 `/`로 바꾼다.
3. 연속된 `/`를 하나로 줄인다.
4. 맨 앞의 `./`를 (반복해서) 뗀다.
5. 소문자로 바꾼다. 하루의 PC가 Windows라 경로 대소문자를 구분하지 않는다.
6. `cwd`가 있으면 `cwd`에도 1~5를 적용하고 끝의 `/`를 뗀 뒤, 경로가 `cwd + "/"`로 시작하면 그 부분을 뗀다. `cwd`가 `/`이면 뗀 결과가 빈 문자열이므로 경로 맨 앞의 `/`를 뗀다. 절대 경로로 적은 일꾼과 상대 경로로 적은 일꾼을 같은 파일로 보기 위해서다.
7. 끝의 `/`를 뗀다.

예: `normalizePath("D:\\Repo\\src\\A.ts", "d:/repo")` → `"src/a.ts"`, `normalizePath("./src//a.ts", null)` → `"src/a.ts"`.

## 4. 묶기: `groupFindings(reports: WorkerReport[], options?: { lineWindow?: number }): FindingGroup[]`

```ts
interface WorkerReport { jobId: string; cwd: string | null; findings: Finding[] }
interface GroupItem { jobId: string; file: string | null; line: number | null; severity: Severity; content: string }
interface FindingGroup {
  file: string | null;        // 정규화한 경로. 위치 없는 지적이면 null
  lineFrom: number | null;    // 묶음 안 가장 작은 줄
  lineTo: number | null;      // 묶음 안 가장 큰 줄
  reporters: number;          // 묶음에 지적을 넣은 서로 다른 jobId 수
  severity: Severity;         // 묶음 안 가장 높은 심각도
  items: GroupItem[];         // file은 원문 그대로
}
```

`lineWindow` 기본값은 3이다 (`DEFAULT_LINE_WINDOW` export).

규칙:

1. 각 지적의 파일을 그 보고의 `cwd`로 정규화한다. 정규화 결과가 빈 문자열이면(`./`, 작업 폴더 자체 등) 파일 없는 지적(규칙 4)으로 다룬다. `items`의 `file`, `line`은 원문 그대로 둔다.
2. **줄 있는 지적**: 같은 파일끼리 줄 오름차순으로 정렬한다(같은 줄이면 입력 순서: 보고 순서, 그다음 보고 안 순서). 앞에서부터 묶음을 만든다. 묶음의 기준 줄은 묶음 첫 지적의 줄이다. 다음 지적의 줄 − 기준 줄 ≤ `lineWindow`이면 같은 묶음, 아니면 새 묶음을 시작한다. 연쇄로 늘어나지 않는다. 예: 창 3에서 40, 42, 44 → [40, 42], [44].
3. **파일만 있고 줄 없는 지적**: 같은 파일의 줄 없는 지적끼리 한 묶음이다. 줄 있는 묶음과는 합치지 않는다. `lineFrom`, `lineTo`는 null.
4. **파일 없는 지적**: 묶지 않는다. 지적 하나가 묶음 하나다. `file`, `lineFrom`, `lineTo`는 null.
5. `reporters`는 묶음 안 서로 다른 `jobId` 수다. 한 일꾼이 같은 묶음에 지적 두 개를 넣어도 1명이다.
6. `items` 순서: 줄 오름차순(null은 뒤), 같으면 입력 순서.
7. 묶음 정렬: `reporters` 내림차순 → `severity` 높은 순(high > medium > low) → `file` 오름차순(null은 맨 뒤) → `lineFrom` 오름차순(null은 뒤) → 입력에서 먼저 나온 묶음.

## 5. 도구 `assign_same`

입력:

| 필드 | 형식 |
| --- | --- |
| `prompt` | 문자열, 필수. 모든 일꾼에게 같은 지시 |
| `cwd` | 문자열, 필수. 모든 일꾼의 작업 폴더 |
| `workers` | 배열 2~5개. 항목은 `role`, `provider`, `model`, `thinking`, `mode` (뜻과 규칙은 `assign`과 같다. role과 provider 중 정확히 하나) |
| `title` | 선택. 모든 일꾼에 같은 제목 |

동작:

- 각 일꾼을 `assign_many`와 같은 규칙으로 동시에 시작한다(`toStartInput` 재사용). prompt는 `prompt + "\n\n" + FINDINGS_INSTRUCTION`이다.
- 한 일꾼의 실패가 나머지를 막지 않는다. 일부만 실패해도 호출은 성공이다.
- 반환: `{ started, failed, job_ids, results }`. `results`는 `assign_many`와 같은 모양(`{index, job_id, role?}` 또는 `{index, error, message}`). `job_ids`는 시작된 일의 ID를 index 순서로 모은 배열이다. 지휘자가 그대로 `gather`에 넣는다.
- 설명문에 "공급자가 다른 일꾼을 섞을수록 서로 다른 시각을 얻는다"와 흐름(`assign_same` → `gather` 반복)을 적는다.

## 6. 도구 `gather`

입력: `job_ids` (1~10개, 중복은 하나로), `timeout_seconds` (선택, `wait`와 같은 상한 규칙).

동작:

- 넣은 일이 **전부** 끝날 때까지(done, failed, cancelled) 또는 남은 일이 모두 `needs_permission`일 때까지 또는 시간이 다 될 때까지 기다린다. `wait`와 다르게 하나 끝났다고 돌아오지 않는다. 엔진 `status`를 `pollMs`마다 읽는다.
- 시간이 다 되면 그때까지 끝난 일만으로 묶어 돌려준다. 다시 부르면 처음부터 다시 모은다(서버는 상태를 저장하지 않는다).
- 끝난 일 각각:
  - 분류는 `engine.result`가 돌려준 `state`를 따른다. 먼저 끝난 일은 다른 일을 기다리는 동안 다시 읽지 않으므로 그 사이 steer로 다시 돌기 시작했을 수 있다. result의 state가 running이면 `still_running`, needs_permission이면 `needs_attention`에 넣는다. `workers[].state`도 이 값이다.
  - `done`: `engine.result`의 `text`를 `parseFindings`로 읽는다. 성공하면 `WorkerReport`(cwd는 `status`의 cwd)로 묶기에 넣는다. 실패하면 `unparsed`에 넣는다.
  - `failed`, `cancelled`: `not_done`에 넣는다.
- 모르는 ID는 `unknown`에 따로 담는다. 넣은 ID를 전부 모를 때만 호출이 `job_not_found`로 실패한다. 엔진이 꺼진 경우 같은 다른 오류는 호출 전체가 실패한다(`wait`와 같다). `status`와 `result` 사이에 일이 사라지면 그 일만 `unknown`으로 간다.

반환 (JSON 키는 snake_case):

```ts
{
  complete: boolean,            // still_running과 needs_attention이 모두 비었으면 true
  workers: { job_id, provider, model, state, findings: number | null }[], // 넣은 순서, unknown 제외. findings는 해석 성공 시 개수
  groups: {
    file, line_from, line_to,
    reporters,                  // 이 위치를 짚은 일꾼 수
    of,                         // 해석에 성공한 일꾼 수 (분모)
    severity,
    items: { job_id, provider, file, line, severity, content }[]
  }[],
  unparsed: { job_id, reason, text }[],   // text는 앞 4000자(UTF-16 단위). 넘으면 끝에 "…(잘림)"을 붙인다. 4000번째 단위가 서로게이트 쌍의 앞쪽이면 3999에서 자른다
  not_done: { job_id, state, error }[],   // failed, cancelled
  needs_attention: { job_id, state: "needs_permission" }[],
  still_running: string[],
  unknown: { job_id, error, message }[],
  timeout_seconds: number
}
```

- `groups`는 `groupFindings` 결과 순서 그대로다.
- `of`는 모든 묶음에 같은 값이다. 해석에 성공했고 지적이 0개인 일꾼도 분모에 들어간다("봤는데 문제없다"도 한 표).

## 7. 오류 메시지

`AGENTS.md` 규칙대로 원인과 다음 할 일을 한 문장씩 담는다. 예: 형식 밖 답변의 `reason`은 "답변 끝에 findings 블록이 없습니다." 같은 원인 문장이고, `gather` 설명문에 "unparsed의 text를 직접 읽거나 steer로 형식대로 다시 써 달라고 요청한다"를 적는다.

## 8. 완료 기준

- `npm run check` 통과 (Ubuntu, Windows CI).
- 테스트 작성자가 이 문서만 보고 쓴 테스트가 통과하고, 구현에 결함을 하나씩 넣었을 때 실패한다.
- 실제 확인: 공급자가 다른 일꾼 3명(claude, codex, antigravity)에게 같은 리뷰를 맡기고 `gather`로 묶인 결과 한 장을 받는다.
