# Maestro

**Codex와 Claude Code에 맡긴 일을 한 화면에서 관리하세요.** 프로젝트별 진행 상황을 보고, 결정이 필요한 업무만 검토함에서 확인할 수 있습니다.

[**Windows용 최신 ZIP 다운로드 · x64**](https://github.com/moses-song/Maestro/releases/latest/download/Maestro-Windows-x64.zip)　·　[Windows ARM64](https://github.com/moses-song/Maestro/releases/latest/download/Maestro-Windows-arm64.zip)　·　[macOS / Linux](./docs/source.md)　·　[이용 조건](./LICENSE)

![예시 프로젝트 7개와 업무 31개가 표시된 Maestro 대시보드](./docs/screens/demo.png)


## Windows에서 시작하기

**ZIP 다운로드 → 모두 압축 풀기 → `Maestro.exe` 더블클릭**

| 내 PC | 받을 파일 |
| --- | --- |
| Intel 또는 AMD 64비트 | [Maestro-Windows-x64.zip](https://github.com/moses-song/Maestro/releases/latest/download/Maestro-Windows-x64.zip) |
| ARM 기반 Windows PC | [Maestro-Windows-arm64.zip](https://github.com/moses-song/Maestro/releases/latest/download/Maestro-Windows-arm64.zip) |

- **Node.js 포함** · npm 설치, 터미널 명령, 첫 실행 빌드가 필요 없습니다.
- **폴더 유지** · 압축을 푼 뒤 `Maestro.exe`와 `app` 폴더를 함께 두세요.
- **버전 확인** · Windows의 **설정 → 시스템 → 정보 → 시스템 종류**에서 PC 종류를 확인하세요.

> GitHub의 **Code → Download ZIP**은 소스 코드입니다. 실행 파일은 위 표 또는 [최신 릴리스](https://github.com/moses-song/Maestro/releases/latest)에서 받으세요.

## 체험 모드

`Maestro.exe` 첫 화면에서 **체험 모드 → 체험 시작**을 누르세요. 앱이 이 PC에 서버를 준비한 뒤 예시 업무를 엽니다.

| 둘러볼 곳 | 해 볼 일 |
| --- | --- |
| **검토함** | 예산표와 회의록이 다를 때 어떤 자료를 쓸지 선택해 보세요. |
| **대기열** | 같은 폴더를 쓰는 두 업무 중 하나가 기다리는 이유를 확인하세요. |
| **시작 화면 → 내 업무** | 예시를 닫고 실제 계정으로 전환하세요. |

체험 중에는 로그인과 모델 호출이 없고, 예시 업무는 종료하면 사라집니다.


## 계정과 새 업무

### 1. 계정 연결

**내 업무 → 왼쪽 아래 계정 및 에이전트**

| 표시된 상태 | 다음 동작 |
| --- | --- |
| **미설치** | [Codex](https://developers.openai.com/codex/cli/) 또는 [Claude Code](https://code.claude.com/docs/en/setup) 중 사용할 하나를 설치하고 **연결 다시 확인** |
| **로그인 필요** | **로그인**을 누르고 공식 사이트에서 인증 |
| **연결됨** | 계정 이름을 확인하고 **닫기** |

<details>
<summary>계정 연결 화면 보기</summary>

![계정 및 에이전트 창의 설치 안내와 연결 다시 확인 버튼](./docs/screens/account.png)

</details>

### 2. 첫 업무 보내기

| 순서 | 누를 곳 | 입력 예시 |
| --- | --- | --- |
| ① | **프로젝트 옆 ＋** | 개인 연습 폴더의 전체 경로 → **추가** |
| ② | **새 업무 → 프로젝트 폴더** | 방금 추가한 폴더 선택 |
| ③ | **업무 지시** | 이 폴더의 문서 이름과 용도를 표로 정리해 줘. 모르는 항목은 ‘확인 필요’로 표시해 줘. |
| ④ | **담당 에이전트 → 모델 · 추론 · 권한** | 첫 연습은 **읽기 전용**으로 선택합니다. Codex 추가 승인 방식도 여기서 바꿀 수 있습니다. |
| ⑤ | **업무 보내기** | 대시보드에서 진행 상태 확인 |

**[Markdown으로 입력하기](./docs/guide.md#markdown으로-입력하기)** · 새 업무와 채팅창에 Markdown을 붙여 넣으면 제목·목록·표가 바로 표시됩니다. 같은 자리에서 편집하세요. **Shift + Enter**로 목록의 다음 항목이나 표의 다음 행을 추가할 수 있습니다.

<details>
<summary>새 업무 입력 화면 보기</summary>

![프로젝트, 업무 지시, 담당 에이전트, 검토 담당과 권한을 지정하는 창](./docs/screens/new-task.png)

</details>

> 기본 권한은 **폴더 수정**입니다. 읽기 전용을 선택해도 Maestro는 프로젝트의 `Maestro` 폴더에 완료 보고서를 저장합니다.

**Codex에서 계속 ‘이번만 허용’을 묻는다면** [나 대신 승인](./docs/guide.md#나-대신-승인)을 확인하세요. 폴더 권한과 추가 승인 방식은 따로 설정합니다.

| 원하는 동작 | 설정 위치 |
| --- | --- |
| 저위험 요청만 대신 승인하기 | **실행 설정 → 실행·동기화 → 나 대신 승인** (기본값) |
| 한 업무에서 직접 판단하기 | **새 업무 또는 메시지 입력란 → 직접 승인** |
| 대신 승인하거나 차단한 이유 보기 | **업무 상세 → 실행 기록 → 승인 기록** |

**나 대신 승인**은 작업 폴더의 목록·파일 검색과 로컬 Git 이력 조회를 한 번에 처리합니다. **폴더 수정** 모드에서는 하위 폴더 생성과 직접 지시한 기존 파일 수정도 대신 승인합니다. 재시도에도 같은 기준을 적용합니다. [명령과 파일별 승인 예시](./docs/guide.md#적용-범위)

### 3. 결과 확인

| 업무 상태 | 확인할 곳 |
| --- | --- |
| **진행 중** | 업무 상세 → **다음 요청 예약**으로 후속 지시 준비 |
| **검토 필요** | **검토함** → 질문에 답변하거나 결과 확인 후 **검토 완료** |
| **완료** | **결과·정리** → `결과요약.md` 또는 파일명 클릭 → **탐색기에서 보기** |

**[5. 파일 변경 검증](./docs/guide.md#파일-변경-검증)**은 파일을 새로 만들거나 수정한 경우에만 진행합니다. Maestro가 변경 전후 비교표를 만들고, 검토 에이전트가 프로젝트 문맥과 업무 지시가 파일에 반영됐는지 확인합니다.

**업무 상세 → 파일 변경 검증**에서 파일별 판정과 이유를 확인하세요. **작업 전후 경로**와 `결과요약.md`에는 프로젝트 기준 경로와 기록된 변경 순서가 남습니다. 설명·조회만 했다면 파일 검증을 생략합니다.

**비교 확인 필요**가 뜨면 파일별 사유를 살펴보세요. **해당 파일만 다시 비교**를 선택해 그대로 보내면 작업을 반복하지 않고 미판정 파일만 다시 읽습니다.

**실제 업무와 자동 검토**는 선택한 서비스에 자료를 전송하고 사용량이나 비용이 발생할 수 있습니다. 교차 검토를 쓰면 두 서비스에 자료가 전달됩니다.

## 더 알아보기

| 궁금한 내용 | 안내 |
| --- | --- |
| 계정 변경 · 모델 선택 · 예약 | [업무 사용법](./docs/guide.md) |
| 자동 완료 · 검토 기준 5가지 | [검토 기준](./docs/guide.md#검토-기준) |
| 결과 파일 · 부산물 삭제 | [파일과 보고서](./docs/guide.md#파일과-보고서) |
| 연결 오류 · 앱 업데이트 · 데이터 이전 | [문제 해결](./docs/troubleshooting.md) |
| 소스 실행 · 테스트 · Android USB 연결 | [실행 환경별 안내](./docs/source.md) |

**비상업적 사용 전용** · 원본을 내려받아 사용할 수 있습니다. 별도 허락 없는 상업적 이용·수정·재배포는 금지됩니다. 다른 사람에게는 [공식 저장소 링크](https://github.com/moses-song/Maestro)를 공유하세요.

[이용 조건](./LICENSE) · [GitHub 약관상 플랫폼 내 포크](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#5-license-grant-to-other-users) · 외부 구성 요소는 각각의 이용 조건을 따릅니다.
