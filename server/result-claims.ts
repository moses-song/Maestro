import type { Finding, Prompt, Task } from '../src/types.ts'
import { ResultFiles } from './result-files.ts'

// A narrow local safeguard for transcription tasks. Do not send document
// bodies, labels or values to a reviewer or persist them in the finding.
type Fact = { value: string; line: number }
function facts(text: string) {
  const rows = new Map<string, Fact | null>()
  let fenced = false
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || line.length > 250) continue
    const m =
      /^\s*(?:[-*|]\s*)?([\p{L}][\p{L}\p{N} ()._-]{0,48}?)\s*[:：|]\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|원|만\s*원|억\s*원|명|건|개|회|일|시간|대|kg|km)\s*\|?\s*$/u.exec(
        line.replaceAll('**', '')
      )
    if (!m) continue
    const key = m[1].trim() + '|' + m[3].replaceAll(' ', '')
    const value = m[2]
      .replaceAll(',', '')
      .replace(/^\+/, '')
      .replace(/(\.\d*?)0+$/, '$1')
      .replace(/\.$/, '')
    rows.set(key, rows.has(key) ? null : { value, line: i + 1 })
  }
  return rows
}

export function checkCopiedFacts(task: Task, job: Prompt, answer: string, claimedLines: number[]): Finding[] {
  const request = job.text.split('[사용자 답변 및 추가 지시]\n').at(-1) || ''
  if (
    !job.attachments?.length ||
    !/(?:첨부|원문|자료|수치|숫자|값).{0,50}(?:그대로|변경 없이|바꾸지|일치시)/.test(request)
  )
    return []
  const refs = job.attachments.map((a) => facts(a.text))
  const findings: Finding[] = []
  function compare(content: string, label: string, exclude: number[] = []) {
    for (const [key, row] of facts(content)) {
      if (!row || exclude.includes(row.line)) continue
      const index = refs.findIndex((ref) => ref.has(key))
      if (index < 0) continue
      const source = refs[index].get(key)
      if (!source || source.value === row.value || refs.some((ref, i) => i !== index && ref.has(key)))
        continue
      findings.push({
        code: 'ungrounded',
        detail:
          label +
          ' ' +
          row.line +
          '행과 첨부 ' +
          (index + 1) +
          '번 ' +
          source.line +
          '행의 같은 항목에 서로 다른 수치가 있습니다.',
        question: '첨부 원문과 대조해 수치를 바로잡을까요?',
        options: ['원문 대조 후 수정'],
      })
      if (findings.length >= 3) break
    }
  }
  compare(answer.slice(0, 24000), '최종 답변', claimedLines)
  const changed = task.work?.reviewEvidence?.changes || []
  const files = new ResultFiles()
  const [message] = files.describe(task, [
    { id: 'result', turnId: '', role: 'agent', text: answer.slice(0, 24000) },
  ])
  const paths = new Set(message.files?.map((f) => f.path))
  let remaining = 4
  for (const path of paths) {
    if (remaining === 0 || findings.length >= 3) break
    if (
      !/\.(?:md|txt)$/i.test(path) ||
      !changed.some(
        (c) => c.path === path && c.file === 'present' && ['add', 'update', 'write', 'diff'].includes(c.kind)
      )
    )
      continue
    remaining--
    try {
      const data = files.preview(task, { kind: 'file', path })
      if (data.text) compare(data.text, path)
    } catch {
      // Unavailable, replaced or protected files cannot establish a mismatch.
    }
  }
  return findings
}
