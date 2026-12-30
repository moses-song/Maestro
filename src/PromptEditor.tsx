import { memo, useDeferredValue, useState, type ComponentPropsWithRef } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import gfm from 'remark-gfm'
import type { Message } from './types.ts'
import { fileFor, InlineFile } from './FileLinks.tsx'
import { clipboardTable, hasMarkdownTable, insideFence } from './markdown-table.ts'

export const RichText = memo(
  ({ text, files, prompt = false }: { text: string; files?: Message['files']; prompt?: boolean }) => (
    <div className={prompt ? 'rich prompt-text' : 'rich'}>
      <Markdown
        remarkPlugins={[gfm]}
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
