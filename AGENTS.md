# vocaloid-company 작업 지침

Claude Code와 Codex가 함께 읽는 지침이다. Claude 전용 내용은 `CLAUDE.md`에 둔다.

## 이 저장소

Claude 앱과 ChatGPT 앱에서 부르는 MCP 서버. 지휘자(대화 중인 Claude나 GPT)가 하루의 PC에서 도는 코딩 에이전트에게 역할을 나눠 일을 맡긴다. 자체 엔진이 작업마다 실행기를 띄워 일꾼 전용 CLI(Codex, Claude, 린의 `agy`)를 직접 실행한다.

## 세션 시작 시 읽을 것

1. `docs/intent.md`: 확정 방향, 절대 선, 하지 않는 것
2. `docs/milestones.md`: 이번 세션의 마일스톤과 완료 기준
3. `docs/decisions.md`: 지금까지의 결정과 이유
4. 엔진을 고칠 때 `docs/engine-design.md`(공통 구조와 린)와 `docs/m9-spec.md`(승인, Codex, Claude). CLI의 실제 동작은 `docs/m9-measured/`

## 지켜야 할 것

- `docs/intent.md`의 절대 선을 코드와 테스트로 지킨다. 웹 읽기 도구와 셸을 한 일꾼에게 함께 주는 경로를 만들지 않는다.
- 기존 relay(codex-relay, agy-relay)의 구조, 프로필 이름, 템플릿을 가져오지 않는다.
- CLI마다 다른 내용은 드라이버 폴더(`src/engine/local/<CLI>/`) 안에만 둔다. 공통 코드(`runner`, `local-engine`, `job-store`)는 드라이버 인터페이스만 알고, 공급자 이름으로 갈라지는 분기를 두지 않는다. `src/engine/` 밖의 모듈은 엔진 인터페이스(`src/engine/types.ts`)만 안다.
- 지금 도는 서버와 실행기가 이 저장소의 `dist`와 `node_modules`를 쓰므로, 일하는 중에는 `npm run build`와 `npm install`을 돌리지 않고, 시험용 빌드는 `npx tsc -p tsconfig.build.json --outDir dist-next`처럼 다른 폴더에 만든다.
- 이번 마일스톤 범위 밖의 기능을 미리 만들지 않는다.
- 기능 추가와 버그 수정이 쉬운 구조로 만든다. 파일 하나는 한 가지 일만 맡고, 같은 이유로 바뀌는 코드는 한곳에 둔다. 동작만 하는 코드를 덧붙이기 전에 있던 구조에 맞는 자리를 찾는다.
- 검토에서 나온 경계 사례는 하루가 실제로 쓰다 만날 일인지 먼저 판단한다. 사실상 볼 일이 없는 드문 경우는 고치지 않고 넘긴다. 데이터를 잃거나 격리가 뚫리는 문제는 드물어도 하루에게 알린다.
- 설계 결정을 바꾸거나 새로 정하면 `docs/decisions.md`에 날짜와 이유를 남긴다.
- 마일스톤을 마치면 `docs/milestones.md`의 상태를 갱신한다.

## 명령

| 목적 | 명령 |
| --- | --- |
| 전체 검사 | `npm run check` (typecheck, lint, test) |
| 빌드(배포할 때만) | `npm run build` |
| 테스트 | `npm test` |
| 포맷 | `npm run format` |

커밋 전에 `npm run check`가 통과해야 한다. CI는 Ubuntu와 Windows에서 같은 검사를 돌린다.

## 코드 규칙

- TypeScript strict, ESM, Node 22 이상. 입력 검증은 zod.
- 포맷과 린트는 Biome. 들여쓰기 2칸, 큰따옴표.
- 사용자에게 보이는 오류 메시지는 원인과 다음 할 일을 한 문장씩 담는다. 예: 일꾼의 로그인 파일이 없으면 그렇게 말하고 로그인 명령을 안내한다.
- 주석은 코드가 보여 주지 못하는 이유만 적는다.
- 하루의 PC는 Windows다. 경로, 프로세스 실행, 줄바꿈에서 Windows를 깨지 않게 한다.

## 문서 문체

문서는 한국어 보고체로 쓴다. 짧은 문장, 구체적인 숫자와 이름, 장식 없는 서식.
