# M4 명세: 작업별 인터넷 권한과 절대 선

2026-12-14 하루 확인. 2026-12-15 개정: 목록 밖 요청을 거절에서 "하루에게 묻기"로 바꿈(6.3, 6.5). 2026-12-16 개정: Claude의 셸은 도메인을 열지 않은 작업에서 허용하고, 허용 밖 요청은 자동 거절로 바꿈(6.3). 구현과 테스트는 이 문서를 기준으로 한다. 구현자와 테스트 작성자는 서로 다른 에이전트다. 테스트 작성자는 구현 코드를 보지 않고 이 문서만 보고 쓴다. 근거가 된 실측은 `docs/paseo-notes.md`의 "M4 실측"에 있다.

## 범위

- 일 맡기기 입력에 도메인 목록(`network.domains`)을 받는다. 생략하면 인터넷은 꺼진다.
- 모든 일꾼을 "일꾼 전용 공급자"로 돌리고, 공급자별 잠금 설정을 항상 넣는다.
- 연 도메인을 작업 단위 출력마다 표시한다.
- 절대 선: 웹 전체 접근을 요청하면 거절한다. v1의 일꾼은 모두 파일을 쓸 수 있기 때문이다.
- Gemini(`antigravity`) 일꾼은 v1에서 거절한다.
- 이번 범위 밖: 원격 연결(M5), Gemini 일꾼 복구, 영상 분석 도구.

## 공급자별 결정 (실측 기준)

| 공급자 | 인터넷 | 파일 쓰기 | 셸 |
| --- | --- | --- | --- |
| `claude` | 지휘자가 준 도메인만 승인 없이, 웹 읽기 도구(`WebFetch`)로. 웹 검색과 다른 도메인은 거절 | 됨 (`acceptEdits` 기준) | 도메인을 열지 않은 작업은 됨(셸의 인터넷은 막지 못함). 도메인을 연 작업은 없음 |
| `codex` | 샌드박스 안은 꺼짐. 도메인을 요청하면 거절 | 됨 (작업 폴더만) | 됨 (샌드박스 안, 네트워크 없음). 샌드박스 밖 실행은 하루에게 물음 |
| `antigravity` | 거절 | 거절 | 거절 |

## 파일 배치

| 파일 | 내용 |
| --- | --- |
| `src/network/domains.ts` | 도메인 목록 검증과 정규화. 엔진과 MCP를 모르는 순수 함수 |
| `src/engine/types.ts` | `NetworkGrant` 형식, `StartJobInput.network`, `JobStatus.network`, `JobResult.network` |
| `src/engine/paseo/mapping.ts` | 일꾼 전용 공급자 이름, 공급자별 잠금 설정을 만드는 순수 함수, 네트워크 라벨 읽고 쓰기 |
| `src/engine/paseo/paseo-engine.ts` | 위 함수로 만든 설정을 `agents.create`에 넣는다 |
| `src/mcp/assign.ts` | 입력 칸 `network` 추가, `toStartInput`이 검증한 값을 넘긴다 |
| `src/mcp/server.ts`, `wait.ts`, `gather.ts` | 출력에 `network` 추가. `SERVER_VERSION`을 `0.4.0`으로 올린다 |
| `test/fake-engine.ts` | 아래 7절의 공급자 규칙을 흉내 낸다 |

## 1. 입력

`assign`, `assign_many`의 항목, `assign_same`(최상위 한 개, 모든 일꾼에 같은 값)에 선택 칸을 더한다.

```json
"network": { "domains": ["docs.python.org", "github.com"] }
```

- `network`를 생략하거나 `domains`가 빈 배열이면 인터넷은 꺼진다.
- `domains`는 문자열 배열, 최대 20개.
- zod 형식 검증(배열, 문자열)은 입력 스키마에서 하고, 개수와 내용 검증은 2절의 `parseDomains`가 한다. 개수를 스키마에서 보면 `assign_many` 호출 전체가 실패하기 때문이다(2026-12-15 개정).

## 2. 도메인 검증 (`src/network/domains.ts`)

```ts
export const MAX_DOMAINS = 20;
export interface NetworkGrant { domains: string[] }   // 정규화된 값. 빈 배열 = 꺼짐
export function parseDomains(input: readonly string[] | undefined): NetworkGrant;
```

정규화: 앞뒤 공백 제거 → 소문자 → 끝의 점 하나 제거. 정규화 뒤 같은 값은 하나로 합치고 처음 나온 순서를 지킨다.

정규화한 값마다 아래를 차례로 검사한다. 걸리면 `ToolError`(`src/mcp/tool-result.ts`)를 코드 `invalid_network`로 던진다. 메시지는 원인 한 문장 + 할 일 한 문장이고, 걸린 값을 따옴표로 담는다.

| 순서 | 조건 | 판정 |
| --- | --- | --- |
| 1 | 빈 문자열 | 거절 |
| 2 | `*` 하나, 또는 `*`를 포함 | 거절. `*`만이거나 `*.` 뒤 점이 없는 값(`*.com`)은 "웹 전체" 사유(절대 선: 파일을 쓸 수 있는 일꾼에게 웹 전체를 줄 수 없음). 그 밖의 `*` 포함(`*.python.org`)은 "와일드카드 미지원, 하위 도메인을 각각 적을 것" |
| 3 | `://`, `/`, `:`, `@`, `?`, `#`, 공백 중 하나를 포함 | 거절. "주소가 아니라 도메인 이름만 적을 것" |
| 4 | 점으로 나눈 조각이 2개 미만 | 거절 (`localhost`, `com` 등) |
| 5 | 모든 조각이 숫자만 (IPv4 모양) | 거절. "IP 주소 미지원" |
| 6 | 조각마다 `[a-z0-9-]` 1~63자, `-`로 시작하거나 끝나지 않음. 전체 253자 이하 | 아니면 거절 |
| 7 | 마지막 조각이 영문자 2~63자 또는 `xn--` 퍼니코드가 아님 | 거절. IP 주소로 해석될 수 있음(`192.0.2.0x1` → `192.0.2.1`, 2026-12-15 개정) |

- 개수가 `MAX_DOMAINS`를 넘으면(정규화·중복 제거 뒤) 거절.
- `input`이 `undefined`면 `{ domains: [] }`.

## 3. 엔진 인터페이스 (`src/engine/types.ts`)

```ts
export interface NetworkGrant { domains: string[] }  // domains.ts의 것을 다시 내보내도 된다
StartJobInput.network: NetworkGrant          // 필수. 꺼짐은 { domains: [] }
JobStatus.network: NetworkGrant | null       // null = 기록 없음 (M4 이전에 맡긴 일)
JobResult.network: NetworkGrant | null
```

- 엔진 `start`는 공급자가 그 권한을 지킬 수 없으면 `EngineError("invalid_input", …)`로 거절한다(7절).
- `EngineErrorCode`는 바꾸지 않는다.

## 4. 맡기기 흐름 (`src/mcp/assign.ts`, `server.ts`)

- `toStartInput`은 `parseDomains(item.network?.domains)`의 결과를 `network`에 넣는다. 역할 파일에는 네트워크 칸이 없다(인터넷은 작업마다 지휘자가 정한다는 결정, decisions.md 2026-12-14).
- 도메인 검증은 엔진을 부르기 전에 한다. 검증에 걸리면 엔진 `start`는 불리지 않는다.
- `assign_many`, `assign_same`에서 한 항목의 검증 실패는 그 항목만 `{index, error: "invalid_network", message}`가 된다. `assign_same`은 최상위 `network`가 잘못되면 모든 항목이 같은 오류가 된다(엔진 호출 0번).
- 성공 응답에 `network`를 더한다: `assign`은 `{job_id, state, role?, network}`, `assign_many`·`assign_same`의 성공 항목은 `{index, job_id, role?, network}`. 값은 정규화된 `NetworkGrant`.

## 5. 출력에 연 도메인 표시

작업 하나를 다루는 출력에는 모두 `network`를 넣는다. 값은 엔진이 돌려준 `NetworkGrant | null`이다.

| 도구 | 위치 |
| --- | --- |
| `status` | 최상위 `network` |
| `result` | 최상위 `network` |
| `wait` | `finished[]` 항목마다 `network` |
| `gather` | `workers[]` 항목마다 `network` |

- `wait`와 `gather`는 이미 `engine.status` 또는 `engine.result`를 부르므로 그 값을 쓴다. 추가 호출을 만들지 않는다.
- 도구 설명(description)에 "network.domains는 그 일꾼에게 열어 준 도메인이고, 빈 배열은 인터넷 꺼짐, null은 M4 이전 작업이라 기록 없음"을 적는다.
- `assign`·`assign_many`·`assign_same`의 `network` 입력 설명에 "생략하면 웹 읽기 도구 꺼짐. 도메인 이름만(예: docs.python.org). 와일드카드·IP·웹 전체는 거절. v1에서 인터넷을 열 수 있는 공급자는 claude뿐이고 웹 읽기 도구로만 열린다. 도메인을 열면 그 일꾼은 셸 명령을 쓸 수 없다"를 적는다.

## 6. Paseo 어댑터

### 6.1 일꾼 전용 공급자

```ts
export const WORKER_PROVIDERS: Readonly<Record<string, string>> = { codex: "vc-codex", claude: "vc-claude" };
```

- 지휘자와 역할 파일은 지금처럼 `codex`, `claude`를 쓴다. 어댑터가 Paseo에 보낼 때만 `vc-codex`, `vc-claude`로 바꾼다(`listModes`, `listModels`, `agents.create` 모두).
- `vc-*` 공급자는 하루의 `~/.paseo/config.json`에 있다. MCP 서버와 플러그인이 없는 별도 설정 폴더(`CODEX_HOME`, `CLAUDE_CONFIG_DIR`)를 쓴다. 설정 방법은 README에 적는다.
- `vc-*`의 모드를 읽지 못하면(공급자 없음) 거절 메시지에 "Paseo에 일꾼용 공급자 vc-codex(또는 vc-claude)가 없습니다. README의 '일꾼 전용 공급자' 절대로 추가하세요"를 담는다.
- 상태 출력의 `provider`는 지휘자가 쓰는 이름(`codex`, `claude`)으로 되돌려 보인다. Paseo 스냅샷의 공급자가 `vc-codex`면 `codex`로 바꾼다. 모르는 이름은 그대로 둔다.
- 순수 함수: `toPaseoProvider(provider: string): string | null`(`WORKER_PROVIDERS`에 없으면 null), `fromPaseoProvider(paseoProvider: string): string`(`vc-codex`→`codex`, `vc-claude`→`claude`, 그 밖은 그대로).

### 6.2 공급자 거절

`resolveMode`(따라서 `start`와 `checkMode`)는 다음을 `ok: false`로 돌린다.

- `antigravity`: "Gemini 일꾼은 v1에서 맡길 수 없습니다. 웹 검색을 끌 수 없고 파일 쓰기를 가둘 수 없기 때문입니다(2026-12-14 실측). 다른 공급자를 고르세요."
- `WORKER_PROVIDERS`에 없는 그 밖의 공급자: "공급자 "X"는 일꾼 전용 설정이 없어 맡길 수 없습니다. codex 또는 claude를 고르세요."

`roles` 도구는 기존대로 `checkMode` 결과로 이런 역할을 `invalid`에 옮긴다.

### 6.3 네트워크 판정 (`mapping.ts`, 순수 함수)

```ts
export type NetworkPlan =
  | { ok: true; providerOptions: Record<string, unknown>; toolPolicy?: PaseoToolPolicy }
  | { ok: false; reason: string };
export function planWorker(provider: string, cwd: string, network: NetworkGrant): NetworkPlan;
```

`provider`는 지휘자 이름(`codex`, `claude`)이다.

`codex`:
- `network.domains`가 비어 있지 않으면 `ok: false`. 사유: "Codex 일꾼에게는 v1에서 인터넷을 열 수 없습니다. 도메인 제한 프록시를 거친 HTTPS 연결이 실패하기 때문입니다(2026-12-14 실측). 인터넷이 필요한 일은 claude에게 맡기세요."
- 비어 있으면 아래 값을 그대로 돌린다. `toolPolicy`는 넣지 않는다. 샌드박스 밖 권한 상승은 승인 요청이 되어 하루에게 간다(2026-12-15 실측).

```json
{
  "web_search": "disabled",
  "approval_policy": "on-request",
  "sandbox_mode": "workspace-write",
  "sandbox_workspace_write": { "writable_roots": ["<cwd>"], "network_access": false }
}
```

`claude`:
- 항상 `toolPolicy.unmatched: "deny"`. `denyMessage`로 거절된 요청을 마지막 답변에 적게 한다.
- 도메인이 있으면 `preapproved`는 `[]`, `providerOptions`는 `{ disallowedTools: ["Bash", "PowerShell", "Monitor"], settings: { permissions: { allow: [...] } } }`. `allow`는 도메인마다 `"WebFetch(domain:<도메인>)"`, 입력 순서대로.
- 도메인이 없으면 `preapproved`는 `Bash`와 `PowerShell`(`kind: "tool"`), `providerOptions`는 `{}`.
- 웹 검색과 목록 밖 도메인은 승인 요청 없이 거절된다.

그 밖의 공급자는 `ok: false`(6.2와 같은 사유).

`start`는 `planWorker`가 `ok: false`면 `EngineError("invalid_input", reason)`를 던지고 `agents.create`를 부르지 않는다. `ok: true`면 `config.providerOptions`와 `config.toolPolicy`(있을 때만)를 넣는다.

### 6.4 네트워크 라벨

- 키 `vocaloid-company-network`(export 상수 `NETWORK_LABEL_KEY`). 값은 도메인을 `,`로 이은 문자열, 꺼짐은 빈 문자열.
- `agents.create`의 `labels`에 소유 라벨과 함께 넣는다.
- `networkLabelValue(grant: NetworkGrant): string`: 도메인을 `,`로 이은 값.
- `readNetworkLabel(labels: Record<string, string> | undefined): NetworkGrant | null`: 키가 없으면 `null`, 빈 문자열이면 `{domains: []}`, 아니면 `,`로 나눈 배열.
- `withCancelledLabel` 등 라벨을 다시 쓰는 곳은 기존 라벨 전체를 함께 보내므로 네트워크 라벨도 남는다. 이 성질을 테스트한다.
- `status`, `result`는 스냅샷 라벨에서 `network`를 읽는다.

### 6.6 steer 거절 (2026-12-15 개정)

- `steerRefusal(agent)`: Paseo 공급자가 일꾼 전용 이름이 아니거나, 네트워크 라벨이 없거나, 현재 모드가 자동 승인 모드면 거절 사유를 돌린다. M4 이전 작업과 기본 공급자로 만든 작업은 잠금 없이 돌았으므로 새 턴을 열지 않는다.
- `steer`는 이 사유가 있으면 `EngineError("invalid_input")`을 던지고 메시지를 보내지 않는다.

### 6.5 자동 승인 모드 거절

- `chooseMode`의 위험 단계 거절과 기본 모드 선택은 그대로다.
- 그 뒤 `unsupervisedModeRefusal(provider, modeId): string | null`로 사람 대신 자동 판정이 승인하는 모드를 거절한다: `codex`의 `auto-review`, `claude`의 `auto`. 명시한 모드와 기본으로 골라진 모드 모두 해당한다. Codex `auto-review`의 자동 검토자는 네트워크 권한 상승을 승인했다(2026-12-14 실측).

## 7. 가짜 엔진 (`test/fake-engine.ts`)

- 공급자: `codex`, `claude`, `antigravity`를 안다. `antigravity`는 `checkMode`에서 `ok: false`.
- `start`: `codex`에 도메인이 있으면 `EngineError("invalid_input")`. 받은 `input.network`를 저장하고, `status`·`result`가 그 값을 `network`로 돌린다.
- 테스트가 `network: null`(M4 이전 작업)을 만들 수 있는 방법을 둔다.

## 8. 테스트가 확인할 것

- 2절의 표를 줄마다 하나 이상: 통과 예(`docs.python.org`, 대문자·공백·끝점 정규화, 중복 제거, 순서 유지), 거절 예(`*`, `*.com`, `*.python.org`, `https://a.com`, `a.com/path`, `a.com:443`, `localhost`, `1.2.3.4`, 64자 조각, `-a.com`, 21개).
- "웹 전체" 사유와 와일드카드 사유가 다른 메시지인지.
- 도메인 검증에 걸리면 엔진 `start`가 불리지 않는지(`assign`, `assign_many`의 해당 항목만, `assign_same` 전체).
- `planWorker`: codex 꺼짐 설정 전체 값, codex+도메인 거절, claude 꺼짐(`{}`), claude 도메인(allow 순서, deny 없음), toolPolicy 값, antigravity·모르는 공급자 거절.
- `unsupervisedModeRefusal`: codex `auto-review`, claude `auto`는 거절, 나머지는 null.
- 라벨: 쓰기·읽기 왕복, 없음→null, 빈 문자열→꺼짐, 중단 라벨을 더해도 네트워크 라벨이 남음.
- 공급자 이름 바꾸기: `codex`↔`vc-codex`, 모르는 이름은 그대로.
- 출력: `assign`, `assign_many`, `assign_same`, `status`, `result`, `wait.finished[]`, `gather.workers[]`에 `network`가 있고 값이 맞는지, null이 그대로 나오는지.
- 역할에서 맡겨도 `network`가 입력대로 넘어가는지. Gemini 역할이 `roles`의 `invalid`로 가는지.
