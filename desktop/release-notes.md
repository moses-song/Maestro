## Codex 나 대신 승인

- 기본값은 **나 대신 승인**입니다. **실행 설정 → 실행·동기화**에서 기본값을, 새 업무와 메시지 입력란에서 업무별 방식을 바꿀 수 있습니다.
- Codex가 보내는 추가 요청 중 확인된 로컬 조회와 제한된 신규 작성만 대신 승인합니다. 개인정보·비용·외부 전송·삭제 등은 직접 확인합니다.
- 보안 위협 징후를 발견하면 요청을 거절하고 작업 중단을 요청합니다. **업무 상세 → 실행 기록**에서 판단 근거를 확인하세요.
- [적용 범위와 한계](https://github.com/moses-song/Maestro/blob/main/docs/guide.md#나-대신-승인)를 확인하세요. PC 전체를 검사하는 백신 기능은 없습니다.

## Windows에서 실행하기

| PC 종류 | 받을 파일 |
| --- | --- |
| Intel 또는 AMD 64비트 | **Maestro-Windows-x64.zip** |
| Windows on ARM | **Maestro-Windows-arm64.zip** |

1. 아래 **Assets**에서 내 PC에 맞는 ZIP을 받으세요.
2. **모두 압축 풀기**를 누르고 `Maestro.exe`를 실행하세요. `app` 폴더를 옆에 두세요.
3. **체험 모드**로 예시 업무를 둘러보거나 **내 업무**에서 Codex 또는 Claude Code를 연결하세요.

Node.js와 대시보드가 포함되어 있습니다. npm 설치나 명령어 입력은 필요 없습니다.

- **Source code**에는 실행 파일이 없습니다. `.sha256`은 ZIP의 무결성 확인용입니다.
- 코드 서명이 없어 Windows에서 게시자 확인 경고가 나올 수 있습니다.
- 비상업적 사용 전용입니다. [이용 조건](https://github.com/moses-song/Maestro/blob/main/LICENSE)과 [첫 업무 안내](https://github.com/moses-song/Maestro#계정과-새-업무)를 확인하세요.
