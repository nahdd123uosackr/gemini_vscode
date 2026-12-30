# Gemini Web for VS Code (비공식 확장)

[gemini.google.com](https://gemini.google.com) 웹 세션(무료 / Google AI Pro / Ultra 구독)을
VS Code Copilot Chat의 모델 선택 목록에 올리는 확장입니다. API 키 없이, 브라우저에 로그인한
그 계정 그대로 Gemini 웹 모델을 VS Code에서 대화형으로 사용할 수 있습니다.

> M365 Copilot을 VS Code에 연결하는 방식(M365CopilotVSCode)의 Gemini판입니다.
> **비공식 프로젝트**이며 Google과 제휴·보증 관계가 없습니다. Gemini 웹 자동화는 Google
> 이용약관에 저촉될 수 있으니 사용 책임은 사용자에게 있습니다. 모델 헤더/프로토콜은
> 예고 없이 바뀔 수 있습니다.

## 구성

```
gemini_vscode/
├── packages/core/   Gemini 웹 프로토콜 코어 (토큰 파싱, StreamGenerate 요청/응답 파싱, 모델 카탈로그)
├── vscode/          VS Code 확장 (LanguageModelChatProvider + 로컬 서버 + Accounts 메뉴)
└── browser/         Chrome 확장 (MV3) — 쿠키 동기화 + 릴레이 실행
```

- VS Code 확장은 `vscode.lm.registerLanguageModelChatProvider`로 모델을 등록합니다.
  Copilot Chat 모델 피커에서 "Gemini Web" 모델을 고르면 됩니다.
- Chrome 확장은 `__Secure-1PSID` / `__Secure-1PSIDTS` 쿠키와 페이지의 부트스트랩 값
  (SNlM0e 등)을 **127.0.0.1 루프백 서버**로 VS Code에 보냅니다. 별도 페어링 설정 없이
  확장이 후보 포트(47831~47833)의 `/health`를 확인해 서버를 자동 발견합니다 (M365 방식).
  세션 비밀값은 VS Code SecretStorage(운영체제 키체인)에만 저장됩니다.
- 전송 방식(`geminiWeb.transport`):
  - `auto` (기본): Chrome 릴레이가 연결돼 있으면 Chrome 프로세스에서 요청을 실행하고,
    아니면 VS Code가 동기화된 쿠키로 직접 호출합니다.
  - `relay`: 항상 Chrome에서 실행합니다. (Google이 쿠키 세션을 기기/브라우저에 묶기 시작한
    형태의 정책 변경에도 가장 강합니다.)
  - `direct`: 항상 VS Code에서 쿠키로 직접 호출합니다.

## 설치

요구 사항: Node ≥ 20 (빌드 시), VS Code ≥ 1.104, Chrome/Edge.

```bash
npm install
npm run build
bash scripts/package.sh   # releases/gemini-web-vscode.vsix + releases/gemini-web-chrome.zip 생성
```

- VS Code: `code --install-extension releases/gemini-web-vscode.vsix`
- Chrome: `chrome://extensions` → 개발자 모드 → "압축해제된 확장 프로그램을 로드합니다" →
  `browser/dist` 선택 (또는 zip을 풀어서 선택)

## 업데이트

- **VS Code 확장**: 하루 한 번 GitHub Releases의 최신 릴리스를 확인하고, 새 버전이 있으면
  알림에서 **Install Update**를 눌러 `.vsix`를 내려받아 설치합니다. 수동 확인은 명령
  **Gemini Web: Check for Updates (GitHub Releases)** 또는 Quick Menu에서 할 수 있습니다.
  자동 확인은 `geminiWeb.update.autoCheck` 설정으로 끌 수 있습니다. VS Code Marketplace를
  사용하지 않으므로 비공식 배포판도 GitHub 릴리스 자산에서 바로 업데이트됩니다.
- **Chrome 확장**: 팝업 아래 **Updates**에서 GitHub Releases 최신 버전을 확인하고 최신 ZIP을
  내려받을 수 있습니다. 압축해제된(unpacked) 확장은 브라우저 보안 정책상 스스로 교체할 수
  없으므로, 받은 ZIP을 확장 폴더에 풀어 덮어쓴 뒤 `chrome://extensions`에서 **다시 로드**를
  누르세요.

## 사용법

1. VS Code 확장과 Chrome 확장(둘 다 설치)만 있으면 됩니다. 토큰 복사·붙여넣기 같은
   페어링 절차는 없습니다.
2. VS Code를 켜 둔 채 gemini.google.com에 로그인하면 쿠키가 자동으로 동기화됩니다.
   VS Code를 나중에 켜도 확장이 주기적으로 다시 찾아 동기화합니다.
   (팝업의 **VS Code에 동기화** 클릭, 또는 명령 **Gemini Web: Sign in with Browser**로도 가능)
3. Copilot Chat을 열고 모델 피커에서 Gemini 모델을 선택해 대화합니다.
4. 연결 확인: **Gemini Web: Test Connection**
5. Chrome 확장 팝업의 **Google 계정** 목록에서 브라우저에 로그인된 다른 Google 계정을
   선택하면 해당 계정 기준으로 토큰을 다시 받아 VS Code에 동기화합니다. **다른 계정 추가…**로
   Google 계정 선택 창을 열어 계정을 추가할 수도 있습니다.

Chrome 확장이 없으면 **Gemini Web: Paste Session Cookies**로 `__Secure-1PSID` 값을 직접
붙여넣어도 됩니다 (DevTools → Application → Cookies).

AI Studio API 키(`Gemini Web: Set Gemini API Key`)를 넣으면 공식 API 모델
(Gemini 2.5 Flash/Pro 등)도 모델 피커에 함께 나타납니다.

Copilot Chat **Agent 모드에서는 도구 호출(tool use)도 동작합니다.** 웹/API 채팅에는
네이티브 function-calling이 없으므로, VS Code가 이번 턴에 제공하는 도구 목록
(`options.tools`)을 프롬프트에 설명하고 모델이 도구 이름의 fenced block으로 호출하면
그것을 `LanguageModelToolCallPart`로 변환해 VS Code가 실제로 실행합니다
(M365 Copilot VS Code 확장의 텍스트 프로토콜 방식 참조). 도구 결과는 다음 요청의
`<tool_response>` 블록으로 모델에 전달됩니다.

**태스크 세션(Chat sessions)**도 지원합니다. Copilot Chat의 세션 목록에서
“Gemini Web” 타입으로 새 세션을 시작하면, Gemini Web 모델(Gemini Auto 기본값)과
주고받은 대화가 세션별로 저장되어 재개할 수 있습니다. 내부적으로 제안 API
(`chatSessionsProvider`)를 사용하므로, 해당 API가 없는 VS Code에서는 세션 목록에
나타나지 않고 일반 모델 피커만 동작합니다. v1은 텍스트 전용이라 세션 안에서는
도구 호출을 하지 않습니다.

## v0.10 추가 기능

모두 이 저장소의 독자 구현이며, M365CopilotVSCode 코드를 복사하지 않았습니다.

### 에디터·리뷰
- **에디터 동작**: 우클릭 → **Gemini Web** 메뉴 또는 명령 팔레트에서 Edit Code… (`Ctrl+Shift+Alt+I`),
  Explain Code, Ask About This Code…, Fix Code, Document Code, Generate Tests, Fix All Problems,
  Review Code. 결과 편집은 바로 디스크에 쓰지 않고 **Pending Changes** 버퍼에 올라갑니다.
- **Keep / Undo 리뷰**: 편집 후 상태바의 `$(diff) N pending` 또는 에디터 제목의 이전/다음 버튼으로
  파일별 diff를 넘기며 **Keep / Undo**. **Undo Last Kept Agent Batch**로 마지막으로 유지한 묶음도 되돌릴 수
  있습니다. `.env`·키 파일 등 민감 파일은 별도 확인을 거칩니다.
- **라인 리뷰 코멘트**: Review Code / Review Changes With Gemini Web이 파일별 JSON 발견 사항을 받아
  VS Code Comments API 코멘트로 달고, **Apply Fix**로 수정안을 Pending Changes에 올립니다.
- **코드 액션**: Problems의 Quick Fix(Fix This Problem)와 선택 영역 Refactor/Rewrite 액션을 제공합니다.
- **인라인 완성(고스트 텍스트)**: 기본 **꺼짐**(웹 쿼터 보호). 상태바 메뉴 또는 명령으로 켜고,
  `Alt+\`로 수동 요청할 수 있습니다. 언어별 비활성화·디바운스·최대 줄 수·타임아웃 설정이 있습니다.

### Git
- **커밋 메시지 자동 작성**: 소스 제어 제목줄의 ✨ 버튼 또는 **Generate Commit Message**.
  staged/working diff와 최근 커밋 스타일을 읽어 Conventional Commits 형식으로 작성하고 SCM 입력창에 넣습니다.
- **자동 커밋**: 기본 꺼짐. 상태바 메뉴에서 켜면 유휴 시간(idleSeconds)과 최소 간격을 지켜 변경을 감지하고,
  Gemini가 `{commit, message}`를 판단해 커밋합니다. merge/rebase/detached, 미저장 문서, Pending Changes,
  Problems 오류가 있으면 건너뜁니다. `confirm` 모드는 항상 확인창을 띄우며, **Undo Last Auto-commit**
  (`git reset --mixed HEAD~1`)로 방금 커밋을 되돌릴 수 있습니다. **push는 절대 하지 않습니다.**

### 프로젝트 이해·도구
- **로컬 프로젝트 인덱스**: 외부 서비스 없이 워크스페이스를 스캔해 파일·심볼·import 그래프를 만들고
  식별자 분리 + BM25 + 경로/심볼/현재 디렉터리 부스트로 검색합니다. `geminiWeb.index.*`로 제외·크기 제한.
- **자동 컨텍스트**: 채팅 요청마다 프로젝트 맵과 검색된 관련 스니펫을 짧게 덧붙입니다(`context.*`).
- **자체 도구 14종** (`gemini_*`, `languageModelTools`로 Copilot Chat Agent 모드에 제공):
  `list_files`, `search_text`, `read_file`, `apply_edits`(Pending Changes에 스테이징), `get_diagnostics`,
  `git_info`, `generate_commit_message`, `git_commit`(확인 후 Conventional Commits 검사), `run_command`(확인 후
  실제 VS Code 터미널/프로세스 실행·출력 캡처), `last_terminal_command`, `search_project`, `project_map`,
  `web_search`(출처 URL 포함), `spawn_agents`(병렬 서브에이전트).
- **터미널 기록**: 셸 통합이 있는 VS Code 터미널 실행을 캡처해 마지막 명령·종료 코드·출력을 보관합니다.
- **환경·언어·스킬 프롬프트**: OS/셸/워크스페이스 정보, 응답 언어(`geminiWeb.language`: auto/en/ko/es),
  최소 변경 스킬, 저장소 지침 파일(`AGENTS.md`, `SKILL.md`, `.github/copilot-instructions.md`),
  `graphify-out/graph.json`이 있으면 graphify 맵을 프롬프트에 주입합니다.
- **커스텀 모델**: `geminiWeb.models.custom` 배열로 웹 모델 정의를 추가할 수 있고, 모델별 일시적 오류
  (한도/미지원)를 12시간/2시간 동안 표시하고 **Update Models**로 초기화합니다.
- **Copilot Chat 참여자**: Chat에서 `@gemini` 선택 후 `/explain`, `/fix`, `/doc`, `/tests`, `/terminal`
  스킬을 사용할 수 있습니다.

### 계정·진단
- **쿠키 만료**: Chrome 확장이 세션 쿠키의 가장 이른 만료 시각을 VS Code로 보내고, 만료 24시간 전부터
  시간당 한 번 숨김 탭으로 `gemini.google.com`을 열어 쿠키 갱신을 시도합니다(사용자 탭은 건드리지 않음).
  만료 5분 전과 만료 시 VS Code 알림, 미로그인/만료 시 확장 아이콘에 빨간 `!` 배지, 팝업에 만료 시각 표시.
- **깊은 로그아웃**: Chrome 팝업의 **Sign out of Google**(두 번 클릭 확인)이 google.com 쿠키·로컬 토큰을
  지우고 VS Code의 웹 세션(쿠키/토큰/만료)도 `/signout`으로 지웁니다. API 키는 유지됩니다.
- **빠른 메뉴**: 상태바의 `$(sparkle) Gemini Web` 클릭 → 계정·세션·만료·Pending·인덱스·자동커밋·딥디버그
  상태와 모든 명령을 한 QuickPick에서 실행.
- **딥 디버그/로그**: `geminiWeb.debug.deep` 토글 시 상세 추적을 메모리 로그에 기록(비밀값 마스킹),
  **Export Log**로 `.txt` 저장, **Clear Log**로 비우기. 상태바에 `$(bug)` 표시.
- **토큰 상태**: **Token Status** 문서에서 relay/세션/만료/토큰 캡처 시각/API 키/인덱스/모델 상태 확인.
- **사용량·컨텍스트 확인(v0.11.5)**: 상태바에 Gemini 웹 계정의 **5시간·주간 한도 잔여량**(`$(dashboard) 5h 잔여 …% · 주간 잔여 …%`)과 마지막 요청의 **컨텍스트 사용량**(`ctx …%`)을 표시합니다. 상태바 사용량 항목을 클릭하거나 빠른 메뉴의 **Show Usage & Context**를 실행하면 현재 사용률·잔여율·초기화 시각·크레딧, 마지막 요청의 모델·프롬프트 문자/추정 토큰·모델 컨텍스트 대비 비율·`maxTranscriptChars` 예산 사용률을 QuickPick 패널로 보여줍니다(텍스트 에디터를 열지 않음). 상세 내용 복사·새로고침 작업도 QuickPick 하단에서 실행할 수 있습니다. 한도는 `gemini.google.com/usage` 페이지에 내장된 `getUsageInfo` 데이터를 Chrome relay(또는 직접 HTTP)로 읽어오며 5분간 캐시합니다.

## 모델

| 모델 | 티어 | 비고 |
| --- | --- | --- |
| Gemini Helium / Neon / Carbon / Argon | 무료 웹 | gemini.google.com 웹 피커의 Gemini 4 계열 (무료 계정은 Helium으로 응답할 수 있음) |
| Gemini Auto / 3 Flash / Flash Thinking / Pro | 무료 웹 | gemini.google.com 계정 한도 적용 |
| Gemini 3 Flash·Pro·Flash Lite (AI Pro) | Google AI Pro | 프리미엄 헤더 |
| Gemini 3 Flash·Pro (AI Ultra) | Google AI Ultra | 프리미엄 헤더 |
| Gemini Helium / 4 Neon / 4 Carbon / 4 Hydrogen / 3.5 Flash Lite / 2.5 Flash·Pro / 2.0 Flash (API key) | 공식 API | AI Studio 키 필요 |

## 설정

| 설정 | 기본값 | 설명 |
| --- | --- | --- |
| `geminiWeb.transport` | `auto` | `auto` / `direct` / `relay` |
| `geminiWeb.port` | `47831` | 루프백 로컬 서버 기본 포트 (바쁘면 다음 포트로 폴백, 확장이 자동 발견) |
| `geminiWeb.hl` | `""` | Gemini 언어 (`""`면 계정 언어) |
| `geminiWeb.maxTranscriptChars` | `48000` | 1회 요청에 보내는 대화 기록 최대 문자 (M365 단문 기준) |
| `geminiWeb.models.maxInputTokens` | `350000` | VS Code에 알리는 컨텍스트 크기(Helium 1M의 35%)이자 토큰 기반 기록 예산의 상한 |
| `geminiWeb.models.maxOutputTokens` | `65536` | VS Code에 알리는 최대 출력 토큰(64K의 100%) |
| `geminiWeb.tools.maxAdvertised` | `20` | 프롬프트에 설명할 도구 최대 개수 (초과분도 호출은 가능) |
| `geminiWeb.tools.maxCatalogChars` | `8000` | 프롬프트에 넣는 도구 설명·스키마 최대 문자 |
| `geminiWeb.tools.includeEditorTools` | `true` | 에디터/호스트 도구도 설명할지 여부 |
| `geminiWeb.tools.duplicates` | `preferEditor` | 겹치는 도구 설명 정책: `preferEditor` / `preferGemini` / `both` |

그 밖의 v0.10 설정(모두 `geminiWeb.` 접두사):
`language`, `editor.model`, `editor.codeActions`, `git.model`, `web.enabled`, `web.model`,
`skills.ponytail`, `skills.agentSkills`, `skills.graphify`, `index.enabled`, `index.maxFiles`,
`index.maxFileKB`, `index.exclude`, `context.autoRetrieve`, `context.maxChars`, `models.custom`,
`chat.maxDurationMinutes`, `subagents.enabled`, `subagents.maxConcurrent`, `subagents.maxSteps`,
`subagents.model`, `autoCommit.enabled`, `autoCommit.mode`, `autoCommit.idleSeconds`,
`autoCommit.minIntervalMinutes`, `autoCommit.waitForErrors`, `autoCommit.model`,
`inlineCompletions.enabled`, `inlineCompletions.triggerMode`, `inlineCompletions.debounceMs`,
`inlineCompletions.maxLines`, `inlineCompletions.timeoutMs`, `inlineCompletions.model`,
`inlineCompletions.disabledLanguages`, `debug.deep`, `notifications.tokenExpiry`.

## 사용량 절약 팁

Gemini 웹 사용량은 매 요청의 프롬프트 토큰과 에이전트의 도구 호출 횟수에 비례합니다.
v0.10.2부터 일반 채팅에는 자체 도구 목록을 붙이지 않고, 치명적 오류(1173/1095/한도 초과 등)로
에이전트가 자동 재시도 루프를 돌지 않도록 오류 안내와 함께 턴을 종료합니다.

v0.10.3은 M365 Copilot의 컨텍스트 절약 방식을 독자 구현해 적용했습니다.

- **도구 설명 예산**: 기본 최대 20개·총 8,000자, 도구 설명 320자·파라미터 설명 90자·파라미터 12개·
  enum 8개로 줄이고 스키마를 압축합니다. 에디터에 같은 기능의 도구가 있으면 기본적으로
  에디터 도구를 설명하고 자체 `gemini_*` 도구는 숨깁니다(설명에서만 빠지고 호출은 가능).
  `geminiWeb.tools.duplicates`로 `preferGemini`/`both`를 선택할 수 있습니다.
- **기록 예산**: 기본 48,000자(요청 24,000자, 일반 메시지 12,000자, 최신 도구 결과 12,000자,
  최근 2개는 전체·이후는 1,500자, 도구 호출 입력 4,000자). `models.maxInputTokens`에 따라
  비례 확대되며 최대 750,000자입니다.
- **1173 오류**: 4회씩 줄이며 재시도하지 않고, 도구 설명을 더 압축한 단문 예산으로 **한 번만**
  재시도합니다. 성공하면 해당 세션은 계속 단문 예산을 사용합니다.
- **파일 도구 우선(v0.10.4)**: 워크스페이스 안의 파일 읽기·검색·편집은 `cat`/`grep`/`sed` 같은 터미널 명령보다 전용 파일 도구를 먼저 쓰도록 프롬프트를 명시하고, 터미널 블록은 빌드·테스트·git 등 실제 명령에만 사용하도록 안내합니다.
- **왕복 절약(v0.10.5)**: 경로와 바꿀 문구가 이미 명확하면 읽기/검색 없이 편집 도구를 바로 호출하고, 검색이 필요하면 파일 목록만 받는 대신 일치 줄과 주변 문맥을 한 번에 받도록 안내합니다.
- **프롬프트 경량화(v0.10.6)**: 도구 안내문의 중복 문장(셸/파일 규칙, `task_complete` 지침)을 한 곳으로 합치고, 무거운 JSON 스키마 대신 `name: 설명` + `param: <설명>` 템플릿으로 도구 목록을 렌더링해 같은 8,000자 예산에 더 많은 도구를 담습니다. 또한 짧은 간결성 지침(직접 답변·군더더기/반복 금지·짧은 요약)을 추가했습니다.
- **M365 대비 개선 반영(v0.11.0)**: Markdown 지침과 최종 리마인더, 읽기 전 편집 확인·긴 파일 분할 작성·진단 확인·옵션 대신 기본값 변경 규칙을 추가했습니다. 기록의 도구 호출은 모델이 쓰는 펜스 형식으로 렌더링하고, `gemini_apply_edits`는 `oldText`/`newText`, `operation`, `writes`, `deletes` 등 변형을 받아 항목별 오류를 보고하며 한 번에 20개로 제한합니다. 진단 도구는 심각도 필터(`error`/`warning`/`all`)와 200개·메시지 300자 상한을 적용하고, 웹 검색은 `[cite:]` 출처를 추출해 답변에 붙입니다. 반복 생성 감지 시 턴을 안전하게 중단하며, 다중 루트(`workspaceFolder`)·신뢰된 작업 영역 전용 쓰기 도구·서브에이전트 `toolInvocationToken` 전달·커밋 `stageAll`/`paths`·터미널 출력 캡처 설정을 지원합니다.
- **호스트 미제공 도구 호출 오류 수정(v0.11.3)**: 호스트가 `options.tools`로 전달하지 않은 자체 도구를 프롬프트에 강제로 추가하던 동작을 제거했습니다. 이 때문에 모델이 `gemini_get_diagnostics` 등을 호출하면 호스트가 `Tool not found`를 반환하고 모델이 "등록되어 있지 않다"고 답하던 문제를 해결했습니다. 또한 `copilot_getErrors` 같은 편집기 진단 도구를 진단 능력으로 인식합니다.
- **GitHub Releases 기반 업데이트(v0.11.4)**: VS Code 확장에 자동·수동 업데이트 확인을 추가했습니다. GitHub Releases의 최신 `gemini-web-vscode.vsix`를 내려받아 VS Code CLI로 설치하고 창 다시 로드(Reload Window)를 안내하며, `geminiWeb.update.autoCheck` 설정과 `Gemini Web: Check for Updates (GitHub Releases)` 명령을 제공합니다. Chrome 확장 팝업에도 최신 릴리스 확인·ZIP 다운로드 UI를 추가했습니다.
- **사용량·컨텍스트 표시(v0.11.5)**: Gemini 웹 계정의 사용한도 잔여량(5시간·주간·일일 한도)과 마지막 요청의 컨텍스트 크기 사용량을 상태바·툴팁·**Show Usage & Context**·빠른 메뉴에 표시합니다. Chrome 확장이 `/usage` 페이지의 `getUsageInfo`를 파싱해 relay로 전달하며, 직접 HTTP 조회도 지원합니다.
- **사용량 상세 QuickPick(v0.11.6)**: **Show Usage & Context**가 텍스트 에디터 문서를 여는 대신 QuickPick 패널로 사용한도·컨텍스트 상세를 표시합니다. 패널 하단에서 새로고침과 상세 내용 복사를 실행할 수 있습니다.
- **컨텍스트 기본값 조정(v0.11.2)**: Helium 모델 한도 기준으로 입력은 1M의 35%(350,000 토큰), 출력은 64K의 100%(65,536 토큰)로 VS Code에 광고하도록 기본값을 변경했습니다.
- **완료된 도구 호출 인식 수정(v0.11.1)**: Gemini 스트리밍 스냅샷 정리 과정에서 마지막 닫는 코드펜스를 지워, 응답 끝의 `key: value`/`SEARCH·REPLACE` 도구 호출(`edit`, `grep` 등)이 "incomplete"로 오인되던 문제를 수정했습니다. 완료된 최종 스냅샷은 닫는 펜스를 보존하고, 펜스가 없더라도 구조가 완전한 헤더형·검색/치환형 호출만 허용합니다.
- **기타 상한**: 프로젝트 자동 컨텍스트 8,000자(맵 ~2,000자, 검색 6건/40줄, 쿼리 1,500자),
  리뷰 40,000자·diff 8,000자·findings 25개, 편집기 코드 16,000자, 터미널 원본 64,000자/모델 전달
  12,000자, 웹 검색 답변 8,000자·출처 12개, 서브에이전트 보고서 20,000자.

- 큰 PDF/파일은 통째로 읽지 말고 필요한 페이지만 요약해 달라고 하거나 새 채팅에서 시작하세요.
- 단순 질의응답은 Agent/자동 모드 대신 일반 Chat 모드를 사용하세요(도구 프로토콜 수십 KB 절약).
- `geminiWeb.maxTranscriptChars`를 더 낮추거나, `geminiWeb.context.autoRetrieve`를 끄거나
  `context.maxChars`를 `2000` 정도로 줄이면 요청당 토큰을 더 줄일 수 있습니다.
- 인라인 완성·자동 커밋·서브에이전트는 필요할 때만 켜세요.

## 보안 메모

- 서버는 `127.0.0.1`에만 바인딩됩니다. 공유 비밀값 대신, 확장은 `/health`의
  `service` 마커로 서버를 확인하고, 서버는 확장 Origin(`chrome-extension://` 등)만
  허용합니다. 웹 페이지가 브라우저를 거쳐 세션을 덮어쓸 수는 없지만, Origin 없는
  로컬 프로세스 호출은 신뢰 전제이므로 공용 머신에서는 주의하세요.
- 쿠키·API 키는 VS Code SecretStorage에만 저장됩니다. 설정 파일이나 로그에 쓰지 않습니다.
- **Gemini Web: Sign Out**을 실행하면 저장된 세션 정보(웹 쿠키·토큰·API 키)가 모두 삭제됩니다.
- Chrome 팝업의 **Sign out of Google**은 브라우저의 google.com 쿠키까지 삭제하며, VS Code의 웹 세션만
  추가로 지우고 API 키는 유지합니다.
- 프로젝트 인덱스·로그·터미널 기록은 로컬 메모리에만 존재하고 외부로 전송되지 않습니다. 로그에는
  쿠키/토큰/API 키가 기록되지 않으며 내보내기 전에 한 번 더 마스킹합니다.

## 한계 (v0.10)

- 이미지 입력은 아직 미지원입니다 (웹 업로드 프로토콜이 별도라 첨부는 플레이스홀더로 표시).
- 태스크 세션은 텍스트 전용입니다 (세션 내 도구 호출·첨부·모델 교체는 후속 과제).
- Gemini 웹 사용 한도는 웹 계정의 한도를 그대로 따릅니다 (1037 에러 = 한도 초과).
- 인라인 완성은 기본 비활성화이며, 켜면 제안마다 웹 요청을 사용합니다.
- 자동 커밋은 커밋만 하며 push/pull은 하지 않습니다. `undoAutoCommit`은 마지막 커밋 하나만 되돌립니다.
- 서브에이전트/채팅 참여자 도구 루프는 VS Code가 제공하는 모델/툴 API에 의존하므로 구버전 VS Code에서는
  일부 기능이 제한될 수 있습니다.
- 프로젝트 인덱스는 첫 워크스페이스 폴더 기준이며, 멀티루트는 폴더별 도구 경로 인자를 아직 완전히 지원하지 않습니다.
- 멀티루트·Firefox 확장·TUI는 이번 범위에 포함되지 않았습니다.

## 개발

```bash
npm run build       # core → vscode → browser
npm run typecheck
npm test            # core 단위 테스트 (프로토콜 파싱 픽스처 포함)
bash scripts/package.sh
```

`vX.Y.Z` 태그를 푸시하면 GitHub Actions가 `.vsix`와 Chrome zip을 릴리스에 첨부합니다.

## English summary (v0.10)

Unofficial VS Code extension that brings your gemini.google.com session (Free / AI Pro /
Ultra) into Copilot Chat as language models, plus a Chrome MV3 companion that syncs the
session cookies over a loopback server it discovers automatically (no pairing secret,
health-checked ports and an extension-Origin allowlist, like the M365 companion) and can relay requests through
Chrome. The browser extension popup can list and switch between multiple signed-in Google
accounts (tokens are re-fetched for the selected account's `/u/<index>/` session and synced to
VS Code). An optional AI Studio API-key mode uses the official Gemini API. Not affiliated with
Google; use at your own risk and responsibility under Google's terms.

v0.10 adds independent implementations of editor actions (inline edit, explain, fix, document,
tests), Keep/Undo pending-edit review with live diffs, review comments, code actions, inline
completions (off by default), commit-message generation, safe idle auto-commit with undo,
a local BM25/symbol project index with automatic context retrieval, 14 workspace tools
(with confirmed terminal execution and parallel sub-agents), environment/language/skill prompts,
custom models with temporary issue tracking, a `@gemini` chat participant, quick status menu,
deep debug/export/redacted log, cookie-expiry monitoring with proactive browser refresh,
and a deep Google sign-out in the Chrome popup. All are original clean-room code.

v0.10.3 adds M365-style context/tool budgets: the tool catalog is capped at 20 advertised tools
and 8,000 characters with compact schemas and editor/duplicate de-duplication (configurable via
`geminiWeb.tools.*`), transcript budgets default to the 48k short baseline with 24k request /
12k message / 12k newest-tool-result limits scaled from `geminiWeb.models.maxInputTokens`
(128k default), and error 1173 retries once with the short prompt and remembers short mode.
Project context, review/diff, editor, terminal, web-search and sub-agent outputs are also bounded.
v0.10.4 additionally tells the model to prefer dedicated read/search/edit file tools over shell commands
(`cat`, `grep`, `sed`, redirection) for workspace files, reserving terminal blocks for real commands.
v0.10.5 tells the model to call the edit tool directly when the file and old/new text are already clear,
and to request matching lines with surrounding context instead of listing files first.
v0.10.6 trims the tool protocol boilerplate (single shell/file rule, shorter `task_complete`
instruction and reminder), renders the tool catalog as compact fenced templates instead of JSON
schemas so more tools fit within the 8,000-character budget, and adds a short conciseness rule.
v0.11.0 adds the remaining M365-gap improvements: Markdown guidance plus a final reminder, protocol
rules for reading before editing, splitting large writes, checking diagnostics and changing defaults
instead of adding opt-ins; fenced tool-call rendering in the transcript; lenient `gemini_apply_edits`
input normalization with per-item errors and a 20-item cap; diagnostics severity filters and caps;
grounded web-search citations propagated through the relay; runaway-repetition detection that stops
the turn cleanly; multi-root `workspaceFolder` support with Restricted Mode gating for write tools;
sub-agent `toolInvocationToken` passthrough; commit `stageAll`/`paths` options; terminal output
capture setting; and an explicit `hl` override for Gemini requests.
v0.11.1 fixes trailing fenced tool calls (`edit`, `grep`, and other key:value / SEARCH-REPLACE tools)
being reported as incomplete: completed snapshots now keep their closing fence, and unclosed header /
edit-pair calls are accepted only when structurally complete.
v0.11.2 changes the advertised defaults to 350,000 input tokens (35% of Helium's 1M context) and
65,536 output tokens (100% of the 64K output cap).
v0.11.3 stops force-advertising own tools the host did not forward in `options.tools`, which made
the model call `gemini_get_diagnostics` only for the host to return `Tool not found`, and recognizes
editor diagnostics tools such as `copilot_getErrors` as the diagnostics capability.
v0.11.4 adds GitHub Releases-based updates. The VS Code extension checks the latest release daily
(or via "Check for Updates (GitHub Releases)"), downloads the release VSIX, installs it through the
VS Code CLI and offers a window reload; `geminiWeb.update.autoCheck` controls automatic checks. The
Chrome companion popup also checks GitHub Releases and downloads the latest ZIP (unpacked Chrome
extensions must be extracted and reloaded manually).
v0.11.5 shows remaining Gemini web usage quota and context-size usage. The status bar displays the
5-hour and weekly remaining percentages plus the last request's context percentage; the tooltip,
quick menu and "Show Usage & Context" command show used/remaining percentages, reset times, credits,
prompt chars/estimated tokens against the advertised model context and transcript char budget. The
Chrome companion fetches and parses the `getUsageInfo` payload embedded in `gemini.google.com/usage`
and returns it over the loopback relay, with a direct HTTP fallback and a 5-minute cache.
v0.11.6 shows the usage/context details in a QuickPick panel instead of opening a text editor
document, with Refresh and Copy details actions at the bottom.
