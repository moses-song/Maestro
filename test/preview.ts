import { sample } from '../server/memory.ts'
import { spawn } from 'node:child_process'
import { defaults } from '../src/types.ts'
import { claudeModels } from '../server/claude.ts'
import { resolve } from 'node:path'
import { dashboard } from '../server/http.ts'
import { fake, flush, complete, job } from './fixture.ts'

const { board, sessions, rpc } = fake()
const read = rpc.call.bind(rpc)
rpc.call = async (method, params) => {
  const result = await read(method, params)
  if (method === 'thread/items/list' && params.threadId === 'test2') {
    result.data[0].item.text = '수정한 [사용 설명서](README.md)와 `src/types.ts` 파일을 확인해 주세요.'
    result.data[1].item.changes = [{ path: 'src/types.ts', diff: '+ 변경 사항 확인' }]
  }
  return result
}
const folders = [
  '디자인 시스템',
  '영업 데이터 분석',
  'Maestro',
  '신규 서비스 기획',
  '팀 위키',
  '운영 자동화',
  '주간 보고서',
]
const titles = [
  '로그인 화면 접근성 개선안 검토',
  '분기별 매출 데이터 요약',
  '프로젝트별 에이전트 작업 현황 확인',
  '신규 회원 온보딩 플로우 설계',
  '회의록 템플릿 추가',
  '정산 자동화 스크립트 검증',
  '프로젝트 진행 상황 정리',
]
for (let i = 0; i < 29; i++) {
  const time = Date.now() / 1000 - (i * 561 + 180)
  sessions.push({
    id: 'test' + i,
    cwd: i === 2 ? resolve('.') : resolve(folders[i % 7]),
    name: titles[i % 7],
    model: 'gpt-6.2-astra',
    reasoningEffort: i % 2 ? 'medium' : 'high',
    updatedAt: time,
    createdAt: time,
  })
}
await board.connect()
board.configure(defaults)
board.review('test2', false)
board.get('test2').findings = [
  {
    code: 'conflict',
    detail: '예산표와 회의록의 예산이 서로 다릅니다.',
    question: '어떤 자료를 기준으로 할까요?',
    options: ['예산표', '회의록', '두 자료 비교'],
  },
]
board.get('test2').info = '자료 충돌·최신본 불명'
const id = board.enqueue({ ...job, title: '대시보드에서 최근 세션 불러오기', cwd: resolve('src') })
await flush()
board.enqueue({ ...job, title: '프로젝트별 업무 목록의 정렬 개선', cwd: resolve('src') })
board.event('item/completed', {
  threadId: board.get(id).threadId,
  turnId: board.get(id).lastTurn,
  item: { type: 'agentMessage', phase: 'commentary', text: '세션을 확인하고 있습니다.', id: 'qa' },
})
const { notify, server } = dashboard(
  {
    board,
    snapshot: () => ({
      ...board.snapshot(),
      demo: true,
      memory: sample(88),
      accounts: {
        codex: { installed: true, signedIn: true, label: '테스트 Codex' },
        claude: { installed: true, signedIn: true, label: '테스트 Claude' },
      },
      models: [...board.snapshot().models, ...claudeModels],
    }),
    reconnect: async () => {},
    launch: async (target, action) => {
      console.log('Preview', action, target.directory ? 'folder' : 'file')
      return { message: '테스트 파일 동작 확인' }
    },
  },
  resolve(process.env.PREVIEW_DIST || 'dist')
)
board.notify = notify
server.listen(4318, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:4318/'
  console.log('Maestro demo · ' + url + ' · Ctrl+C to stop')
  if (process.platform === 'win32' && process.env.MAESTRO_DEMO_BROWSER === '1') {
    const browser = spawn('explorer.exe', [url], { windowsHide: true, stdio: 'ignore' })
    browser.on('error', () => console.log('Open ' + url + ' in your browser.'))
    browser.unref()
  }
})
setInterval(() => {
  for (const t of board.snapshot().tasks) {
    if (t.started && t.id !== id && Date.now() - t.updated > 2200) complete(board, t.id)
  }
}, 500)
