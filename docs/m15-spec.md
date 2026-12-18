# M15 명세: 인사 기록부

2026-12-18 하루 승인. 미쿠의 "인사팀 신설 제안"을 검토한 결과, 별도 인사 에이전트 없이 작업마다 판정을 쌓는 기록부 하나로 시작하기로 했다. 미쿠의 추가 의견(4단계 판정, 미평가 구분, 유형별 조회, 사유, 평가 주체, 표본 수, 소급 평가)은 가볍게 넣을 수 있는 것만 넣었다. 이 문서는 구현과 테스트가 기대는 동작만 적는다.

## 범위

- 판정 기록 파일 `records.jsonl`(덧붙이기만 함).
- 새 도구 `evaluate`(판정 남기기), `records`(기록부 보기).
- `commit` 도구가 `job_id`로 커밋하면 채택 기록을 자동으로 남긴다.
- `roles` 도구의 역할마다 기록 요약 한 줄.
- `JobStatus`에 `cliVersion`을 더한다.
- 하지 않는 것: 별도 인사 에이전트, 종합 점수, 순위, 판정에 따른 자동 배정, 같은 과제를 여러 일꾼에게 맡기는 비교 평가 도구, 수습 기간, 비용 대비 성과 계산, 작업 폴더 보관 기간 변경, 판정 지우기.

## 판정

| 판정 | 뜻 |
| --- | --- |
| `A` | 고치지 않고 쓸 수 있다 |
| `B` | 조금 고쳐서 쓸 수 있다 |
| `C` | 많이 고치거나 다시 해야 한다 |
| `F` | 쓸 수 없다 |

- 판정이 없는 끝난 일은 "미평가"다. 따로 값을 저장하지 않고 계산한다.
- 채택은 판정과 별개다. 커밋된 결과도 지휘자가 고쳐서 넣었을 수 있기 때문이다.

### 평가 주체

| `by_kind` | 뜻 |
| --- | --- |
| `user` | 하루가 판정했다. 지휘자가 하루의 말을 옮겨 적는다 |
| `conductor` | 지휘자(테토, 미쿠 등)가 스스로 판정했다 |
| `worker` | 다른 일꾼(예: auditor)의 검토 결과를 지휘자가 옮겨 적었다 |
| `self` | 일한 일꾼이 자기 결과를 평가한 것을 옮겨 적었다 |

- `by`에는 누가 판정했는지 이름을 적는다(예: `하루`, `미쿠`, `테토`, `auditor vc-…`). 1~60자.
- `self`는 요약 수에 넣지 않고 따로 센다. 나머지 셋이 "외부 평가"다.

### 일 하나의 판정

- 같은 일에 판정이 여러 번 쌓일 수 있다. 요약에 쓰는 판정은 그 일의 외부 평가 중 가장 나중 것 하나다. 고치려면 다시 남긴다.
- 자기평가도 일마다 가장 나중 것 하나만 센다.

## 기록 파일

`<VOCALOID_HOME>/records.jsonl`. 한 줄에 JSON 하나다. 덧붙이기만 하고 고치거나 지우지 않는다.

```json
{"type":"grade","job_id":"vc-…","grade":"B","by":"테토","by_kind":"conductor","comment":"테스트 하나 빠짐","at":"2026-12-18T01:00:00.000Z","job":{"provider":"gemini","model":"gemini-4-neon","cli_version":"1.5.32","role":"engineer","title":"pdf2md 표 수정"}}
{"type":"adopted","job_id":"vc-…","commit":"80aa1dc","files":3,"at":"…","job":{…}}
```

- `job`은 기록할 때의 작업 정보를 그대로 옮긴 것이다. 끝난 지 30일이 지난 작업 폴더는 엔진이 지우므로, 판정만은 작업 폴더 없이도 묶을 수 있게 한다.
- `comment`는 없으면 `null`, 최대 500자.
- 읽을 때 JSON이 아니거나 형식이 틀린 줄은 건너뛰고 그 수를 `skipped_lines`로 알린다. 나머지 기록은 쓴다.
- 동시에 두 줄을 쓰다 섞이는 경우는 넘긴다. 판정은 지휘자가 하나씩 남긴다.

## 지운 작업의 요약

엔진은 끝난 지 30일이 지난 작업 폴더를 다음 작업을 시작할 때 지운다. 판정이 없는 작업과 평가 없이 채택된 작업도 분모로 남아야 평가율과 채택률이 부풀지 않는다(2026-12-18 미쿠 지적).

- 엔진이 작업 폴더를 지우기 직전에 `<VOCALOID_HOME>/archive.jsonl`에 요약 한 줄을 덧붙인다: `{jobId, state, provider, model, cliVersion, role, title, updatedAt}`(`JobFacts`).
- 요약을 쓰지 못하면 그 작업 폴더를 지우지 않는다.
- `Engine.archived()`가 요약 목록을 돌려준다. 같은 `jobId`가 여러 줄이면 나중 줄을 쓰고, 깨진 줄은 건너뛴다. 파일이 없으면 빈 목록이다.
- 기록부가 세는 작업 목록은 `engine.recent(new Date(0))`의 남은 작업과 `engine.archived()` 중 남은 작업에 없는 것을 합친 것이다(`knownJobs(engine)`). 미평가와 `unevaluated` 목록도 지운 작업을 포함한다.
- 이 기능 전에 이미 지운 작업은 되살리지 않는다.

## `evaluate` 도구

입력:

| 칸 | 필수 | 뜻 |
| --- | --- | --- |
| `job_id` | 예 | 판정할 작업 |
| `grade` | 예 | `A`, `B`, `C`, `F` |
| `by` | 예 | 판정한 사람이나 일꾼의 이름 |
| `by_kind` | 예 | `user`, `conductor`, `worker`, `self` |
| `comment` | 아니요 | 짧은 사유. C와 F에는 남기기를 권한다 |

- 작업이 `done`, `failed`, `cancelled`일 때만 받는다. 도는 일(`running`, `needs_permission`)은 `invalid_input`으로 거절하고 끝난 뒤 판정하라고 안내한다.
- 없는 작업은 엔진의 `job_not_found`를 그대로 돌려준다.
- 끝난 지 30일이 안 된 지난 작업도 판정할 수 있다(소급 평가). 작업 폴더를 지운 일은 `status`가 `job_not_found`라 판정할 수 없지만 미평가로는 계속 센다.
- 출력: `recorded`(쓴 줄 그대로), `job_grade`(이 일의 지금 외부 판정, 없으면 `null`), `group`(이 일이 속한 묶음의 요약, `records`의 묶음 한 칸과 같은 모양).

## 채택 기록

- `commit` 도구에 `job_id`를 넣어 커밋이 됐을 때 `{"type":"adopted", "job_id", "commit", "files", "at", "job"}`를 남긴다. `files`는 커밋한 파일 수다.
- `cwd`로 부른 커밋과 push만 하는 호출은 남기지 않는다.
- 기록에 실패해도 커밋 결과는 그대로 돌려준다. 응답에 `record_error`로 이유를 붙인다.
- 같은 일을 여러 번 커밋해도 요약의 채택 수는 일 단위로 한 번이다.

## 묶음과 요약

### 묶는 기준

`records`의 `group_by`로 고른다.

| `group_by` | 열쇠 | 쓰임 |
| --- | --- | --- |
| `worker` (기본) | 공급자, 모델, CLI 버전, 역할 | 버전이 바뀐 뒤 달라졌는지 |
| `model` | 공급자, 모델 | 역할을 합친 전체 |
| `role` | 역할 | 업무 유형별. 역할 없이 맡긴 일은 `role: null` 묶음 |

- 업무 유형은 역할로 대신한다. 역할은 직무(engineer, reviewer, analyst, tester 등)라서 미쿠가 말한 코드 작성, 리뷰, 조사, 문서의 구분과 거의 맞는다. 판정마다 유형을 따로 적는 칸은 두지 않는다.
- 모델이 `null`이면 역할이나 공급자 기본 모델로 돈 일이다. 기본 모델이 바뀌어도 구분되지 않는다.

### 묶음 한 칸

| 칸 | 뜻 |
| --- | --- |
| 열쇠 칸 | `provider`, `model`, `cli_version`, `role` 중 `group_by`에 해당하는 것 |
| `grades` | `{A, B, C, F}` 외부 판정 수(일 단위) |
| `graded` | 외부 판정이 있는 일 수 |
| `unevaluated` | `knownJobs`의 작업(지운 작업의 요약 포함) 중 `done`이나 `failed`로 끝났고 외부 판정이 없는 일 수 |
| `adopted` | 채택 기록이 있는 일 수 |
| `self_grades` | `{A, B, C, F}` 자기평가 수 |
| `line` | 아래 형식의 한 줄 |
| `notes` | 이 묶음의 외부 평가 줄 중 C·F이고 사유가 있는 것, 최근 것부터 5개. 나중에 다른 판정으로 바뀐 줄도 남는다. `{job_id, grade, by, comment, at}` |

- 판정과 채택은 기록 줄의 `job`으로 묶는다. 미평가는 `knownJobs`의 작업 정보로 묶는다.
- 판정, 미평가, 채택이 모두 0인 묶음은 내지 않는다.

### 한 줄 형식

```
A 8 · B 3 · C 1 · F 0 | 평가 12건 · 미평가 5건 · 채택 9건
```

- 자기평가가 있으면 끝에 ` · 자기평가 4건`을 붙인다.
- 기록이 하나도 없으면 `기록 없음`이다.
- 점수, 평균, 순위는 내지 않는다. 표본이 쌓인 뒤 따로 정한다.

## `records` 도구 (읽기 전용)

입력: `group_by`(선택, 기본 `worker`), `role`(선택), `provider`(선택), `job_id`(선택).

- `job_id`가 있으면 그 일의 기록 줄 전체를 시간순으로 돌려준다: `{job_id, entries, job_grade}`. 다른 입력은 무시한다.
- 그 밖에는:
  - `groups`: 묶음 목록. `graded`가 많은 순, 같으면 열쇠 순.
  - `unevaluated`: 외부 판정이 없는 끝난 일(`done`, `failed`), 최근 끝난 것부터 최대 20개. `{job_id, title, role, provider, model, state, finished_at}`. 소급 평가할 일을 고르는 데 쓴다.
  - `unevaluated_count`: 그 전체 수.
  - `skipped_lines`: 읽지 못한 기록 줄 수.
- `role`, `provider`를 넣으면 그 값의 묶음과 미평가 목록만 낸다.
- 작업 목록은 `knownJobs(engine)`이다. 끝난 일의 시각은 `updatedAt`이다.

## `roles` 도구

역할마다 `record` 칸을 더한다. 값은 한 줄 형식이다. 이 역할 이름, 역할의 공급자, 역할의 모델(없으면 `null`)이 모두 같은 일만 센다. 역할 파일의 모델을 바꾸면 새 기록부터 센다는 뜻이다. CLI 버전은 합친다.

- 기록 파일이나 작업 목록을 읽지 못하면 `record`는 `null`이고 `roles` 자체는 실패하지 않는다.

## 엔진 인터페이스

`JobStatus`에 `cliVersion: string | null`을 더한다. `JobRecord.cliVersion` 값이다.

`JobFacts` 타입과 `Engine.archived(): Promise<JobFacts[]>`를 더한다. `src/records/`의 요약 함수는 `JobStatus` 대신 `JobFacts`를 받는다.

## 서버 안내문

다음 뜻을 더한다.

- 일꾼의 결과를 쓰거나 버리기로 정하면 `evaluate`로 A·B·C·F를 남긴다. 하루가 평가하면 `by_kind`는 `user`다. C와 F에는 사유를 짧게 적는다.
- `roles`의 `record`는 원자료다. 역할 선택의 참고로만 쓴다.

## 모듈과 함수

| 파일 | 내보내는 것 |
| --- | --- |
| `src/records/book.ts` | `RecordBook(home)`의 `path`, `append(entry)`, `read()` → `{entries, skipped}`. `recordsPath(home)`. 타입 `RecordEntry`, `GradeEntry`, `AdoptedEntry`, `JobSnapshot`, `Grade` |
| `src/records/summary.ts` | `jobSnapshot(status)` → `JobSnapshot`. `currentGrade(entries, jobId)` → 외부 판정 줄 또는 `null`. `summarize(entries, jobs, {groupBy, role?, provider?})` → 묶음 목록. `unevaluatedJobs(entries, jobs)`. `formatLine(group)`. `roleRecord(entries, jobs, {name, provider, model})` → 한 줄 |
| `src/records/jobs.ts` | `knownJobs(engine)` |
| `src/engine/local/archive.ts` | `archivePath(home)`, `factsOf(job, state)`, `archiveJob(home, facts)`, `readArchive(home)` |
| `src/mcp/tools/records.ts` | `registerRecordTools` (`evaluate`, `records`) |

`RecordBook`은 `ToolContext`에 `records`로 넣는다. `src/records/`는 엔진 인터페이스(`src/engine/types.ts`)와 파일 도우미만 안다.

## 테스트가 볼 것

- 기록 파일: 덧붙이기, 깨진 줄 건너뛰기와 수, 파일이 없으면 빈 기록.
- `evaluate`: 입력 검증, 도는 일 거절, 없는 작업, 끝난 세 상태 모두 받기, 쓴 줄의 `job` 스냅숏(`cli_version` 포함).
- 일 하나의 판정: 외부 평가 중 나중 것, 자기평가 제외, 자기평가만 있으면 미평가.
- 요약: 세 가지 `group_by`, 미평가 계산(`cancelled`와 도는 일 제외), 작업 폴더가 지워진 판정도 묶임, 채택은 일 단위 한 번, `notes` 5개 제한과 C·F만, 빈 묶음 숨기기, 한 줄 형식(자기평가 꼬리, `기록 없음`).
- `records`: `job_id` 보기, `role`·`provider` 거르기, `unevaluated` 20개 제한과 순서.
- `commit`: `job_id` 커밋은 채택 기록, `cwd` 커밋과 push만 하는 호출은 기록 안 함, 기록 실패해도 커밋 결과 유지.
- 지운 작업: 오래된 작업을 지울 때 `archive.jsonl`에 요약이 남음, 요약을 못 쓰면 지우지 않음, `archived()`의 중복과 깨진 줄, 지운 작업이 미평가 수와 `unevaluated`에 들어감, 남은 작업과 겹치면 한 번만 셈.
- `roles`: `record` 칸, 다른 모델의 같은 역할은 세지 않음, 기록을 못 읽으면 `null`.
