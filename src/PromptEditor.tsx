import { memo, useDeferredValue, useState, type ComponentPropsWithRef } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import gfm from 'remark-gfm'
import type { Root, Element, Text } from 'hast'
import type { Finding, Message } from './types.ts'
import { fileFor, InlineFile } from './FileLinks.tsx'
import { clipboardTable, hasMarkdownTable, insideFence } from './markdown-table.ts'

// Use source offsets rather than a text search over rendered HTML. Quotes
// with emphasis or table syntax can cover multiple visible text nodes.
function highlight(source: string, findings: Finding[]) {
  const ranges = findings.flatMap(({ excerpt, line, code }) => {
    if (code !== 'ungrounded' || !excerpt || !line) return []
    const start = source.indexOf(excerpt)
    if (
      start < 0 ||
      start !== source.lastIndexOf(excerpt) ||
      source.slice(0, start).split('\n').length !== line
    )
      return []
    return [{ start, end: start + excerpt.length }]
  })
  ranges.sort((a, b) => a.start - b.start)
  return () => (tree: Root) => {
    function visit(node: Element | Root) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i]
        if (child.type === 'element') {
          visit(child)
          continue
        }
        if (child.type !== 'text') continue
        const offset = child.position?.start.offset
        const end = child.position?.end.offset
        if (offset == null || end == null || source.slice(offset, end) !== child.value) continue
        const segments: (Text | Element)[] = []
        let cursor = offset
        for (const part of ranges) {
          const left = Math.max(cursor, part.start),
            right = Math.min(end, part.end)
          if (left >= right) continue
          if (left > cursor) segments.push({ type: 'text', value: source.slice(cursor, left) })
          segments.push({
            type: 'element',
            tagName: 'mark',
            properties: { title: '근거 확인 필요' },
            children: [{ type: 'text', value: source.slice(left, right) }],
          })
          cursor = right
        }
        if (!segments.length) continue
        if (cursor < end) segments.push({ type: 'text', value: source.slice(cursor, end) })
        node.children.splice(i, 1, ...segments)
      }
    }
    visit(tree)
  }
}

export const RichText = memo(
  ({
    text,
    files,
    findings,
    prompt = false,
  }: {
    text: string
    files?: Message['files']
    findings?: Finding[]
    prompt?: boolean
  }) => (
    <div className={prompt ? 'rich prompt-text' : 'rich'}>
      <Markdown
        remarkPlugins={[gfm]}
        rehypePlugins={findings?.some((f) => f.excerpt) ? [highlight(text, findings)] : []}
        urlTransform={(url) => (fileFor(files, url) ? url : defaultUrlTransform(url))}
        components={{
          a: ({ href, children }) => {
            if (prompt && (!href || !/^https?:\/\//i.test(href))) return <span>{children}</span>
            const file = fileFor(files, href)
            if (file) return <InlineFile file={file}>{children}</InlineFile>
            return href && /^https?:\/\//i.test(href) ? (
              <a href={href} rel="noopener noreferrer" target="_blank">
                {children}
              </a>
            ) : (
              <code>{children}</code>
            )
          },
          img: ({ src, alt }) => {
            const file = fileFor(files, typeof src === 'string' ? src : undefined)
            return file ? (
              <InlineFile file={file}>{alt || file.path}</InlineFile>
            ) : (
              <span>[이미지 · {alt || '첨부 파일'}]</span>
            )
          },
          table: ({ children }) => (
            <div className="table-over">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {prompt ? text : text.replace(/\[\[(?:MAESTRO|RELAY):(INPUT|BLOCKED)\]\]\s*$/, '')}
      </Markdown>
    </div>
  )
)
type EditorProps = Omit<ComponentPropsWithRef<'textarea'>, 'value' | 'onChange'> & {
  value: string
  onValue: (value: string) => void
  label?: string
}
export function PromptEditor({ value, onValue, label, ...props }: EditorProps) {
  const [preview, setPreview] = useState<boolean>()
  const [converted, setConverted] = useState<{ before: string; after: string }>()
  const draft = useDeferredValue(value)
  const show = !!value.trim() && (preview ?? hasMarkdownTable(value))
  function change(text: string) {
    onValue(text)
    setConverted(undefined)
    if (!text) setPreview(undefined)
  }
  return (
    <div className="md-editor">
      <div className="md-tools">
        {label ? <label htmlFor={props.id}>{label}</label> : <span>Markdown</span>}
        {converted && converted.after === value && (
          <button type="button" onClick={() => change(converted.before)}>
            표 변환 취소
          </button>
        )}
        <button type="button" aria-pressed={show} disabled={!value.trim()} onClick={() => setPreview(!show)}>
          {show ? <EyeOff size={14} /> : <Eye size={14} />} {show ? '미리보기 닫기' : '미리보기'}
        </button>
      </div>
      <textarea
        {...props}
        value={value}
        onChange={(e) => change(e.target.value)}
        onPaste={(e) => {
          const raw = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
          const el = e.currentTarget
          const prefix = value.slice(0, el.selectionStart),
            suffix = value.slice(el.selectionEnd)
          if (!raw || raw.length > el.maxLength || insideFence(prefix)) return
          const table = clipboardTable(raw)
          if (!table && !hasMarkdownTable(raw)) return
          const insertion =
            (prefix && !prefix.endsWith('\n') ? '\n\n' : '') +
            (table || raw) +
            (suffix && !suffix.startsWith('\n') ? '\n\n' : '')
          const next = prefix + insertion + suffix
          if (next.length > el.maxLength) return
          e.preventDefault()
          change(next)
          if (table) setConverted({ before: prefix + raw + suffix, after: next })
          setPreview(true)
          const caret = prefix.length + insertion.length
          requestAnimationFrame(() => {
            if (el.value === next) el.setSelectionRange(caret, caret)
          })
        }}
      />
      {show && (
        <div className="md-preview" role="region" aria-label="Markdown 미리보기">
          <RichText text={draft} prompt />
        </div>
      )}
    </div>
  )
}
