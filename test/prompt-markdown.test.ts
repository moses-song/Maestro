import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getSchema } from '@tiptap/core'
import { extensions, parsePrompt, promptText } from '../src/prompt-markdown.ts'
import { clipboardTable } from '../src/markdown-table.ts'

const schema = getSchema(extensions)
function document(text: string) {
  const doc = schema.nodeFromJSON(parsePrompt(text))
  doc.check()
  return doc
}

test('pasted Markdown is an editable document and survives submission and draft restoration', () => {
  const md = [
    '## 실행 계획',
    '- **먼저** 확인\n- 다음',
    '1. 검토\n2. 완료',
    '- [x] 작성\n- [ ] 공유',
    '> 참고',
    '~~~ts\nconst foo = 1\n~~~',
    clipboardTable('항목\t담당\nA|B\t기획')!,
  ].join('\n\n')
  const doc = document(md)
  assert.deepEqual(
    doc.content.content.map((n) => n.type.name),
    ['heading', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'table']
  )
  assert.equal(doc.child(1).firstChild?.firstChild?.firstChild?.marks[0].type.name, 'bold')
  assert.equal(doc.lastChild?.lastChild?.firstChild?.textContent, 'A|B')
  const text = promptText(doc.toJSON())
  assert.ok(document(text).eq(doc))
  assert.match(text, /- \[x\] 작성\n- \[ \] 공유/)
  assert.doesNotMatch(text, /<table|<strong|<div/)
})

test('plain review decisions, Windows filenames and code remain usable as prompts', () => {
  for (const input of [
    '비교하지 못한 파일의 지시 반영 여부를 다시 확인할까요? → 해당 파일만 다시 비교',
    'C:\\Work folder\\src\\a_b.ts 수정해 줘',
    '일반 문장\n두 번째 줄',
    '[검토 질문]\n수정 A -> B',
    'git status --short --branch',
  ]) {
    assert.equal(promptText(document(input).toJSON()), input)
  }
  const code = document('~~~md\n# 예시\n- **그대로**\n열1\t열2\n~~~')
  assert.equal(code.firstChild?.type.name, 'codeBlock')
  assert.equal(code.textContent, '# 예시\n- **그대로**\n열1\t열2')
})

test('HTML and remote image syntax stay inert and visible next to rich text', () => {
  const literal = '![문서](https://example.invalid/a.png)\n<img src="example.png">'
  const doc = document('## 제목\n\n' + literal)
  assert.equal(doc.lastChild?.type.name, 'paragraph')
  assert.equal(promptText(doc.toJSON()), '## 제목\n\n' + literal)
})
