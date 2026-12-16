// 지휘자가 읽는 안내문. 여러 도구의 설명에 함께 쓰는 문장도 여기에 둔다.
export const FLOW =
  "권장 흐름: roles로 역할을 고른다 → assign 또는 assign_many로 맡긴다 → wait로 기다린다(끝난 일이 나오면 남은 ID로 다시 wait) → 필요하면 result로 답변을 다시 읽는다. 코드 리뷰처럼 같은 일을 여러 명에게 맡길 때: assign_same으로 맡긴다 → 받은 job_ids로 gather를 부른다(still_running이 남아 있으면 같은 job_ids로 다시 gather).";

/** 앱이 연결할 때 한 번 읽는 서버 안내. ChatGPT는 앞 512자만으로 뜻이 통하게 쓰라고 안내한다. */
export const SERVER_INSTRUCTIONS = `하루의 Windows PC에서 도는 코딩 에이전트(Codex, Claude Code, Gemini)에게 일을 맡기는 서버다. PC의 파일·코드를 다루는 일, 여러 모델에게 함께 맡길 일, 오래 걸리는 일에 쓴다. PC가 필요 없는 짧은 일에는 쓰지 않는다. 순서: roles → assign 또는 assign_many → wait. 같은 리뷰를 여러 명에게 맡길 때는 assign_same → gather. wait와 gather는 한 번에 오래 기다리지 않으므로 still_running이 남으면 다시 부른다. needs_attention은 Codex나 Claude가 승인을 기다리는 일이고, 하루가 PC의 Paseo 앱에서 승인해야 진행된다.

맡기기 전에 작업 폴더(cwd)의 절대 경로를 모르면 하루에게 묻는다. 일꾼은 이 대화를 보지 못하므로 필요한 맥락을 prompt에 모두 적는다. 웹 읽기는 기본으로 꺼져 있고 network.domains로 작업마다 연다. 도메인을 연 claude는 셸 명령을 쓸 수 없으므로, 웹 조사와 명령 실행이 모두 필요하면 두 작업으로 나눈다. gemini(린)는 샌드박스 안에서 일해서 셸과 도메인을 함께 쓸 수 있고, Paseo 앱이 꺼져 있어도 된다. 작업 ID는 다음 대화에서도 쓸 수 있으므로 일이 남은 채 답변을 끝낼 때는 ID를 함께 적는다.

린이 작업 폴더 밖이나 인터넷에서 막히면(refusals나 답변에 나온다) 필요한지 판단해 approve로 좁게 열어 주고 wait로 이어 간다. codex와 claude의 거절은 나눠서 다시 맡기거나 하루에게 알린다. 린은 커밋하지 않는다. 일이 끝나면 changes로 변경을 읽고, 맞으면 commit으로 필요한 파일만 커밋하고 push한다.

승인은 지휘자가 판단하고, 되돌릴 수 없는 다섯 가지만 하루에게 먼저 묻는다: (1) 복구되지 않는 삭제와 덮어쓰기, (2) 배포·공개·메일·메시지처럼 남이 보게 되는 것, (3) 돈과 계정, (4) 비밀번호·키·개인 문서를 읽는 것, (5) 관리자 권한·보안 설정·프로그램 설치 같은 PC 설정 변경. 커밋과 push는 묻지 않는다. 단, 올리면 바로 배포되는 저장소의 push는 배포로 본다.

roles나 assign 계열의 응답에 notices가 있으면 하루에게 한 번 전하고, 맡긴 일은 그대로 진행한다.`;

export const NETWORK_OUTPUT =
  "network.domains는 맡길 때 미리 열어 준 도메인이고(그 뒤 하루가 Paseo 앱에서 개별 승인한 접근은 들어가지 않음), 빈 배열은 미리 연 도메인 없음(claude는 이때 셸로 인터넷에 나갈 수 있고 그 접근은 기록되지 않음), null은 M4 이전 작업이라 기록 없음이다. refusals는 작업 폴더 밖이라 거절된 파일 요청이고(gemini만 기록, 나머지는 null), 셸 안에서 막힌 일은 답변에만 나온다.";
