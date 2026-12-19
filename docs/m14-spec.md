# M14 명세: 작업 알림, 진행 상황 구분, 바뀐 작업 모아 보기

2026-12-17 하루 승인("진행해"). 조사와 설계는 Claude Doc "작업 완료 알림과 비동기 지휘 설계안"(https://claude.ai/artifact/JUTqVJzV4BxRKHbRsjaQkK)에 있다. 이 문서는 구현과 테스트가 기대는 동작만 적는다. 범위는 설계안의 A, B, C1이다. ChatGPT MCP Events 실험(C2)은 다음 마일스톤이다.

## 하루가 정한 것

- 폰 알림은 Discord 웹훅으로 받는다. PC 앞에서는 Windows 알림(토스트)도 띄운다. 둘 다 무료다.
- 알림 이벤트는 완료, 실패, 승인 요청, 멈춤 네 가지다.
- 멈춤 기준: codex, claude, gemini(린)는 모델 활동이 10분 없을 때, gemini-api는 20분이다.
- 멈춤은 턴마다 한 번만 알리고 `status`에 표시한다. 작업을 스스로 중단하지 않는다.
- 웹훅 주소는 비밀이다. PC의 설정 파일에만 두고 대화에 붙여 넣지 않는다.

## 범위

- 새 모듈 `src/notify/`: 설정 읽기, 메시지 만들기, 채널(토스트, Discord), 보내기.
- 실행기(`runner.ts`)가 턴 끝, 승인 요청, 감시 타이머에서 알림을 보낸다. 실행기는 `notify` 함수만 받는다(`RunnerOptions`). 엔진과 드라이버는 채널을 모른다.
- 드라이버 인터페이스에 멈춤 기준 시간(`stallAfterMs`)을 더한다.
- `state.json`에 턴 시작 시각, 실행기 생존 신호, 보낸 알림, 멈춤 시각을 더한다.
- `status`, `wait`에 경과 시간, 건강 판정, 보통 걸리는 시간을 더한다.
- 새 도구 `updates`와 서버 안내문 변경.
- 하지 않는 것: MCP Events, MCP Tasks, 진행률(몇 단계 중 몇 단계), 예상 완료 시각, 작업 자동 중단, `JobState`에 값 더하기.

## 절대 선

- 알림은 샌드박스 밖의 실행기가 보낸다. 일꾼에게 네트워크, 도구, 환경 변수를 더 주지 않는다. 알림 설정 파일 경로와 내용을 일꾼에게 넘기지 않는다.
- 웹훅 주소는 오류 문구, `events.jsonl`, 도구 응답 어디에도 남기지 않는다.

## 설정 파일

`<VOCALOID_HOME>/notify.json`. 기본 위치는 `%USERPROFILE%\.vocaloid-company\notify.json`이다.

```json
{
  "discord_webhook_url": "https://discord.com/api/webhooks/…",
  "toast": true,
  "events": ["done", "failed", "needs_permission", "stalled"],
  "quiet_under_seconds": 120,
  "seen_grace_seconds": 90,
  "group_batches": true
}
```

| 칸 | 기본값 | 뜻 |
| --- | --- | --- |
| `discord_webhook_url` | 없음 | 있으면 Discord로 보낸다. `https://discord.com/api/webhooks/` 또는 `https://discordapp.com/api/webhooks/`로 시작해야 한다 |
| `toast` | `true` | Windows에서 토스트를 띄운다. Windows가 아니면 무시한다 |
| `events` | 네 가지 모두 | 보낼 이벤트 |
| `quiet_under_seconds` | `120` | 턴이 이보다 짧게 끝난 완료와 실패는 보내지 않는다. 지휘자가 `wait`로 지켜보는 짧은 일까지 폰을 울리지 않기 위해서다. 0이면 모두 보낸다 |
| `seen_grace_seconds` | `90` | M17. 승인 요청과 끝난 일을 이만큼 기다렸다가, 지휘자가 그 사이 답하지 않았거나 결과(`wait`, `gather`, `result`)를 받아 가지 않았을 때만 보낸다. 0이면 바로 보낸다. 0~600 |
| `group_batches` | `true` | M17. `assign_many`와 `assign_same`으로 함께 맡긴 일은 모두 끝난 뒤 받아 가지 않은 일만 한 번에 보낸다 |

- 파일이 없으면 아무것도 보내지 않고 기록도 남기지 않는다.
- 파일을 읽지 못하거나 형식이 틀리면 보내지 않고, 그 작업의 `events.jsonl`에 `notify_error` 한 줄을 남긴다. 일은 계속한다.
- 실행기는 알림을 보낼 때마다 파일을 새로 읽는다. 하루가 파일을 고치면 다음 알림부터 바로 적용된다. `seen_grace_seconds`와 `group_batches`만 실행기가 시작할 때 읽으므로 다음에 맡긴 일부터 적용된다.

## 이벤트와 시점

| 이벤트 | 시점 | 한 번만 |
| --- | --- | --- |
| `done` | 턴이 `done`으로 끝나 최종 상태를 쓴 뒤 | 턴마다 |
| `failed` | 턴이 `failed`로 끝나 최종 상태를 쓴 뒤 | 턴마다 |
| `needs_permission` | 기다리는 승인 요청이 0개에서 1개 이상이 된 순간 | 0개로 돌아갔다가 다시 생기면 또 보낸다 |
| `stalled` | 감시 타이머가 멈춤으로 판정한 순간 | 턴마다 |

- `cancelled`는 보내지 않는다. 지휘자나 하루가 한 일이다.
- 앞 실행기가 죽어 다음 실행기가 `failed`로 정리한 턴(`INTERRUPTED_MESSAGE`)은 보내지 않는다. 지휘자가 다시 지시해서 드러난 일이다.
- 알림으로 넘긴 이벤트는 `state.json`의 `notified`에 적고, 다음 턴이 시작하면 비운다. 최종 상태와 `notified`는 한 번에 쓴다. 그래서 실행기가 다시 떠도 같은 턴의 완료를 두 번 보내지 않는다.
- 알림 보내기는 기다리되 10초를 넘기지 않는다. 실패해도 턴의 결과는 바뀌지 않는다. 실패하면 `events.jsonl`에 `{"notify_error": {"at", "channel", "event", "detail"}}`를 남긴다. `detail`에는 HTTP 상태나 오류 이름만 넣고 주소는 넣지 않는다.

## 메시지

한 줄 제목과 한 줄 본문이다. 결과 본문, 작업 폴더 경로, 프롬프트는 넣지 않는다.

- 제목: `[완료]`, `[실패]`, `[승인 필요]`, `[멈춤?]` 뒤에 작업 이름. 작업 이름은 `title`, 없으면 역할 이름, 없으면 공급자 이름이다.
- 본문: `<공급자>[, <역할>] · <경과> · <작업 ID>`. 경과는 턴 시작부터 지금까지이고 `11분 23초`, `45초`, `1시간 2분` 꼴이다.
  - `failed`면 본문 다음 줄에 오류 문구의 첫 문장을 최대 120자까지 붙인다.
  - `stalled`면 `마지막 모델 활동 N분 전` 을 붙인다.
- Discord: `{"content": "**<제목>**\n<본문>", "username": "Vocaloid Company", "allowed_mentions": {"parse": []}}`을 POST한다. 2xx가 아니면 실패다. 다시 보내지 않는다.
- 토스트: Windows PowerShell(`powershell.exe`)의 `Windows.UI.Notifications`로 띄운다. 제목과 본문은 명령줄에 넣지 않고 환경 변수로 넘긴다. 종료 코드가 0이 아니면 실패다.

## 진행 상황 구분

`state.json`(`JobStateFile`)에 칸을 더한다. 이전 작업에는 없다.

| 칸 | 쓰는 쪽 | 뜻 |
| --- | --- | --- |
| `turnStartedAt` | 실행기 | 이 턴을 시작한 시각 |
| `heartbeatAt` | 실행기 | 실행기가 살아 있다는 신호. 턴 시작과 30초마다 |
| `stalledAt` | 실행기 | 이 턴에서 멈춤으로 판정한 시각. 다음 턴에서 비운다 |
| `notified` | 실행기 | 이 턴에 보낸 이벤트 |
| `lastTurnMs` | 실행기 | 마지막으로 `done`이 된 턴의 길이 |

- `progress.lastActivityAt`은 모델 활동에만 쓴다(M13에서 정함). 생존 신호는 `heartbeatAt`이다. 둘을 섞지 않는다.
- `JobRecord`에 `role`(역할 이름 또는 null)을 더한다. 역할로 맡긴 일만 채운다.

### 건강 판정

공통 함수 하나(`health.ts`)가 판정한다. 공급자 이름으로 갈라지지 않고 드라이버의 `stallAfterMs`만 쓴다. `running`과 `needs_permission`인 일에만 판정하고, 끝난 일은 `null`이다.

위에서부터 처음 맞는 줄을 쓴다. 기준 시각은 `progress.lastActivityAt`, 없으면 `turnStartedAt`이다.

| 순서 | 조건 | 판정 |
| --- | --- | --- |
| 1 | `heartbeatAt`이 있고 3분보다 오래됐다 | `runner_lost` |
| 2 | 승인 요청을 기다리는 중이다 | `waiting_approval` |
| 3 | `progress.phase`가 `queued`나 `retrying`이다 | `waiting` |
| 4 | 기준 시각에서 `stallAfterMs`보다 오래 지났다 | `stalled` |
| 5 | 기준 시각에서 2분보다 오래 지났다 | `quiet` |
| 6 | 그 밖 | `active` |

- `quiet`은 정상일 수 있다(긴 사고, 긴 명령, 영상 처리). `stalled`도 알림과 표시만 하고 중단하지 않는다.
- 기준 시각도 `turnStartedAt`도 없으면(M14 이전에 시작한 일) `active`다.
- 기준 시간: codex, claude, gemini 10분, gemini-api 20분. gemini-api는 interaction을 만들 때와 끝날 때만 `lastActivityAt`을 바꾸므로 20분은 "interaction 하나가 20분째 돈다"는 뜻이다. 차례를 기다리거나 한도 뒤 쉬는 동안은 3번 줄의 `waiting`이다.

### 감시 타이머

- 실행기는 턴마다 30초 간격 타이머를 돌린다. 할 일은 `heartbeatAt` 쓰기와 건강 판정이다.
- 판정이 `stalled`이고 이 턴에 `stalledAt`이 없으면 `stalledAt`을 쓰고 `stalled` 알림을 보낸다.
- 턴이 끝나면 타이머를 멈춘다.

### 보통 걸리는 시간

- 턴이 `done`으로 끝나면 실행기가 `<VOCALOID_HOME>/durations.json`에 `{provider, role, ms, at}`을 더한다. 공급자와 역할 묶음마다 최근 20개만 남긴다. 동시에 쓰다 하나를 잃는 것은 넘긴다.
- `typical_s`는 같은 공급자와 역할의 최근 기록 중앙값(초, 반올림)이다. 기록이 3개 미만이면 `null`이다. 추정치다.

## 도구 출력

### `status`

기존 칸에 더한다.

- `role`, `title`
- `elapsed_s`: 지금 턴의 경과(초). 끝난 일은 마지막 턴의 길이(`turnStartedAt`부터 `updatedAt`까지), 없으면 `null`.
- `health`: 위 판정. 끝난 일은 `null`.
- `stalled_at`, `heartbeat_at`
- `typical_s`

### `wait`

- 기존 칸은 그대로 둔다. `still_running`도 ID 목록 그대로다.
- `running`을 더한다: `still_running`의 일마다 `{job_id, elapsed_s, health, typical_s}`.

### `updates` (새 도구, 읽기 전용)

입력: `since`(ISO 시각, 선택). 생략하면 24시간 전이다.

출력:

- `checked_at`: 이번 확인 시각. 다음에 `since`로 넣는다.
- `needs_attention`: 승인을 기다리는 일. `{job_id, title, role, provider, approvals}`. `since`와 관계없이 모두 넣는다.
- `stalled`: 건강 판정이 `stalled`나 `runner_lost`인 도는 일. `since`와 관계없이 모두 넣는다. `{job_id, title, role, provider, elapsed_s, health, last_activity_at}`.
- `finished`: `since` 이후에 끝난(`done`, `failed`, `cancelled`) 일. `{job_id, title, role, provider, state, finished_at, elapsed_s, error}`. 결과 본문은 넣지 않는다. 최근 것부터 최대 20개.
- `running_count`: 그 밖에 돌고 있는 일의 수.

결과 본문은 `wait`에 `finished`의 ID를 넣어 한 번에 받는다(끝난 일은 기다리지 않고 바로 돌아온다).

### 엔진 인터페이스

`Engine.recent(since: Date): Promise<JobStatus[]>`를 더한다. 도는 일, 승인을 기다리는 일, `since` 이후 바뀐 일을 돌려준다. `JobStatus`에 `role`, `title`, `turnStartedAt`, `heartbeatAt`, `stalledAt`, `health`, `elapsedMs`, `typicalMs`를 더한다.

## 서버 안내문

다음 뜻을 더한다.

- 오래 걸릴 일(영상 분석, 큰 구현)은 `wait`를 두세 번 불러도 `still_running`이면 작업 ID를 남기고 답을 마친다. 끝나면 하루에게 알림이 간다.
- 하루가 "확인해", "끝났어?"처럼 물으면 `updates`를 한 번 부르고, 끝난 일은 `wait`로 결과를 받아 보고한다.

## 모듈과 함수

테스트는 아래 이름으로 부른다.

| 파일 | 내보내는 것 |
| --- | --- |
| `src/notify/config.ts` | `readNotifyConfig(home)` → `{kind: "missing"}`, `{kind: "invalid", reason}`, `{kind: "ok", config: {discordWebhookUrl, toast, events: Set, quietUnderMs}}`. `notifyConfigPath(home)` |
| `src/notify/message.ts` | `formatNotice(notice: JobNotice)` → `{title, body}`. `formatDuration(ms)` |
| `src/notify/discord.ts` | `sendDiscord(url, text, fetch?, timeoutMs?)` → 성공 `null`, 실패면 주소 없는 짧은 이유 |
| `src/notify/toast.ts` | `showToast(text, runPowerShell?, timeoutMs?)` → 성공 `null`, 실패면 짧은 이유. `runPowerShell(args, env, timeoutMs)`를 바꿔 끼울 수 있다 |
| `src/notify/notifier.ts` | `createNotifier(home, {fetch?, runPowerShell?, platform?})` → `notify(notice)` → 실패 목록 `{channel: "config" \| "discord" \| "toast", detail}[]`. 던지지 않는다 |
| `src/engine/local/health.ts` | `judgeHealth(state, stallAfterMs, now)`, `elapsedMs(state, now)`, 상수 `HEARTBEAT_MS`, `RUNNER_LOST_AFTER_MS`, `QUIET_AFTER_MS`, `DEFAULT_STALL_AFTER_MS` |
| `src/engine/local/durations.ts` | `recordDuration(home, {provider, role, ms, at})`, `typicalMs(home, {provider, role})`, `durationsPath(home)` |
| `src/engine/local/runner.ts` | `runJob(store, jobId, drivers, {notify?, heartbeatMs?, pollMs?, approvalTimeoutMs?})`. `notify`는 `JobNotice`를 받아 실패 목록을 돌려주는 함수다 |
| `src/engine/local/turn-watch.ts` | `TurnWatch({writer, stallAfterMs, intervalMs?, now?, onStalled})`의 `start()`, `stop()`, `tick()` |
| `src/mcp/updates.ts` | `collectUpdates(engine, since?, now?)` |
| `src/engine/types.ts` | `JobNotice`, `Health`, `Engine.recent(since)`, `JobStatus`의 새 칸 |

`test/fake-engine.ts`의 `FakeEngine`에는 `recent`와, status 칸을 덮어쓰는 `setStatus(jobId, patch, changedAt?)`가 있다.

## 테스트가 볼 것

- 설정: 파일 없음, 깨진 JSON, 허용하지 않는 웹훅 주소, 기본값, 이벤트 끄기, `quiet_under_seconds`.
- 메시지: 네 이벤트의 제목, 경과 표기, 실패 문구 자르기, 프롬프트와 경로가 들어가지 않음.
- Discord: 보내는 본문, 2xx가 아닐 때 실패, 10초 제한, 오류 기록에 주소가 없음.
- 실행기: 턴 끝의 `done`·`failed` 알림과 `notified` 기록, `cancelled`는 보내지 않음, 승인 요청이 0에서 1이 될 때만 알림, 감시 타이머의 `heartbeatAt`과 턴당 한 번의 `stalled`, 알림이 실패해도 결과가 같음.
- 건강 판정 표의 모든 줄.
- `durations.json`과 `typical_s`(3개 미만이면 null, 중앙값, 최근 20개).
- `updates`: 세 묶음 나누기, `since` 기본값, `checked_at`.
