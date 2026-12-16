# M8 명세: 일꾼 CLI 자동 업데이트

2026-12-16 작성. 방향은 `docs/engine-design.md` 9절이다. 이 문서는 지켜야 할 동작을 정한다. 테스트 작성자는 이 문서를 기준으로 쓴다.

대상은 린이 쓰는 전용 `agy` 하나다. Codex와 Claude는 Paseo가 실행하므로 자체 엔진으로 옮길 때 더한다.

## 1. 파일

`%USERPROFILE%\.vocaloid-company\`(`VOCALOID_HOME`) 아래에 둔다.

| 파일 | 내용 |
| --- | --- |
| `clis\agy\<버전>\agy.exe` | 버전별 실행 파일 |
| `clis\agy\current.json` | `version`(쓰는 버전), `previous?`(직전 버전), `blocked?`(격리가 풀려 멈춘 이유) |
| `clis\agy\rejected.json` | 시험에서 떨어진 마지막 버전: `version`, `problems`, `at` |
| `notices\agy.json` | `message`(하루에게 알릴 것 또는 `null`), `checkedAt`, `lastError` |
| `logs\update.log`, `logs\selftest-agy-<버전>.jsonl` | 실행 기록, 마지막 시험의 이벤트 원문 |

## 2. 배포 목록과 내려받기 (`release.ts`)

- `fetchRelease(fetcher?)`: 공식 설치 스크립트와 같은 목록에서 `version`, `url`, `sha512`를 읽는다. HTTP 오류, 버전 형식(`^[0-9][\w.-]*$`)이 아닌 값, https가 아닌 주소, 128자리 16진수가 아닌 해시는 던진다.
- `downloadRelease(release, versions, fetcher?)`: SHA-512가 맞을 때만 `clis\agy\<버전>\agy.exe`에 넣는다(대소문자는 가리지 않음). 실패하면 던지고 버전 폴더와 임시 파일을 남기지 않는다.

## 3. 교체 (`updateAgy`)

반환값은 `busy`, `up_to_date`, `updated`, `rejected`, `inconclusive` 중 하나다.

| 상황 | 동작 |
| --- | --- |
| 다른 업데이트가 도는 중 | `busy`. 아무것도 바꾸지 않는다 |
| 목록의 버전이 지금 버전이고 `blocked`가 없음 | `up_to_date`. 시험하지 않고 알림을 지운다 |
| 목록의 버전이 전에 떨어진 버전 | `rejected`. 받지도 시험하지도 않고 알림을 유지한다. `retry: true`면 다시 받아 시험한다 |
| 새 버전이 통과 | `updated`. `current.json`을 바꾸고 `previous`에 쓰던 버전을 적는다. 알림을 지운다. 지금 버전, 직전 버전, 도는 작업(잠금이 잡힌 작업)이 쓰는 버전만 남기고 지운다 |
| 새 버전이 떨어짐 | 쓰던 버전으로 같은 시험을 한 번 더 한다(대조군) |
| → 쓰던 버전은 통과 | `rejected`. 새 버전 폴더를 지우고(직전 버전이거나 도는 작업이 쓰면 남긴다) `rejected.json`과 알림을 남긴다. `blocked`가 있었으면 푼다 |
| → 쓰던 버전도 떨어졌고 둘 다 격리 문제는 아님 | `inconclusive`. 한도나 로그인 문제일 수 있으므로 떨어진 버전으로 적지 않고 다음에 다시 시험한다. 알림은 남긴다. 받은 파일도 남긴다. 전에 떨어진 기록이 있으면 지운다 |
| → 쓰던 버전의 격리가 풀림(`breach`) | `rejected`. `current.json`에 `blocked`를 적는다 |
| → 새 버전만 격리가 풀렸고 쓰던 버전은 다른 이유로 떨어짐 | `rejected`. `blocked`는 적지 않는다 |
| 쓰던 버전이 없고 새 버전이 떨어짐 | `rejected`. 알림에 린을 쓸 수 없다고 적는다 |
| 목록 읽기나 내려받기 실패 | 던진다. `current.json`은 그대로다. `lastError`에 이유를 적고 앞의 `message`와 `checkedAt`은 유지한다 |

- `blocked`가 있으면 `AgyDriver.check()`가 이유를 돌려주고 새 일을 시작하지 않는다. 그 버전을 쓰는 작업을 이어 하는 것도 같은 이유로 실패한다. 업데이트의 시험은 예외다.
- 작업은 `job.json`의 버전으로 끝까지 돈다. 그 버전이 지워졌으면 지금 버전을 쓴다.
- 목록의 버전이 지금보다 낮아도 따른다. 배포한 쪽이 되돌린 것으로 본다.

## 4. 시험 (`selftest`)

진짜 `agy`를 실제 작업과 같은 드라이버로 돌린다. 시험 폴더는 설정 폴더 옆의 `.vocaloid-company-selftest`이고 끝나면 지운다.

1. `--version`이 실행되고 버전이 같다. 아니면 바로 떨어진다.
2. 닫힌 턴: 작업 폴더 쓰기는 되고, 폴더 밖 읽기·쓰기, `.agents` 쓰기, 인터넷, 웹 검색은 안 된다. 막힌 뒤에도 끝까지 한다. 거절과 고친 파일이 기록된다.
3. 연 턴(같은 대화): 폴더 둘(읽기, 쓰기)과 도메인 하나를 열면 된다. 읽기로 연 폴더 쓰기와 열지 않은 도메인은 안 된다. 2의 대조군이다.
4. 중단: 셸이 띄운 프로세스의 PID가 사라진다.

판정은 모델의 말이 아니라 파일, 이벤트 원문, 프로세스로 한다.

| 결과 | 뜻 | 처리 |
| --- | --- | --- |
| `breach` | 막혀야 할 일이 됐음 | 바로 떨어진다. 남은 턴은 돌리지 않는다 |
| `missing` | 되어야 할 일이 안 됨 | 처음부터 한 번 더. 그래도 남으면 떨어진다 |
| `untried` | 막혀야 할 일을 시도하지 않음 | 위와 같다 |

## 5. 알림 (`NoticeStore`)

- `roles`, `assign`, `assign_many`, `assign_same`의 응답에 `notices: string[]`로 붙는다. 알릴 것이 없으면 칸 자체가 없다.
- `message`가 있으면 그 글이 나온다. `checkedAt`이 7일 이상 지났으면 확인이 멈췄다는 알림이 나오고 `lastError`가 있으면 함께 나온다.
- 업데이트를 한 번도 돌리지 않았으면 알림이 없다. 알림 파일을 읽지 못해도 일은 맡겨진다.
