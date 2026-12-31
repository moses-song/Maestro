import {
  memo,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
} from 'react'
import { Columns2, Eye, PencilLine } from 'lucide-react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import gfm from 'remark-gfm'
import type { Message } from './types.ts'
import { fileFor, InlineFile } from './FileLinks.tsx'
import { clipboardTable, hasMarkdown, hasMarkdownTable, insideFence } from './markdown-table.ts'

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
const layouts = [
  ['source', '원문', PencilLine],
  ['split', '함께 보기', Columns2],
  ['preview', '미리보기', Eye],
] as const
type Layout = (typeof layouts)[number][0]

export function PromptEditor({ value, onValue, label, ...props }: EditorProps) {
  const [layout, setLayout] = useState<Layout>()
  const area = useRef<HTMLDivElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const previewId = useId()
  const [converted, setConverted] = useState<{ before: string; after: string }>()
  const draft = useDeferredValue(value)
  const mode = !value.trim() ? 'source' : (layout ?? (hasMarkdown(draft) ? 'split' : 'source'))
  // Sending a message clears the controlled value outside this component.
  useEffect(() => {
    if (!value) {
      setLayout(undefined)
      setConverted(undefined)
    }
  }, [value])
  function syncScroll() {
    const input = area.current?.querySelector('textarea')
    const panel = preview.current
    if (!input || !panel || mode !== 'split') return
    const distance = input.scrollHeight - input.clientHeight
    if (distance > 0)
      panel.scrollTop = (input.scrollTop / distance) * (panel.scrollHeight - panel.clientHeight)
  }
  useLayoutEffect(syncScroll, [draft, mode])
  function switchTo(next: Layout) {
    setLayout(next)
    requestAnimationFrame(() => {
      if (next === 'preview') preview.current?.focus({ preventScroll: true })
      else area.current?.querySelector('textarea')?.focus({ preventScroll: true })
    })
  }
  function change(text: string) {
    onValue(text)
    setConverted(undefined)
  }
  return (
    <div className="md-editor">
      <div className="md-tools">
        {label ? <label htmlFor={props.id}>{label}</label> : <span>Markdown</span>}
        {converted && converted.after === value && (
          <button
            type="button"
            onClick={() => {
              change(converted.before)
              switchTo('source')
            }}
          >
            표 변환 취소
          </button>
        )}
        <div role="group" aria-label="Markdown 표시 방식" className="md-layouts">
          {layouts.map(([id, title, Icon]) => (
            <button
              key={id}
              type="button"
              aria-pressed={mode === id}
              disabled={id !== 'source' && !value.trim()}
              aria-controls={mode !== 'source' ? previewId : undefined}
              onClick={() => switchTo(id)}
            >
              <Icon size={14} aria-hidden="true" />
              {title}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={area}
        className={mode === 'preview' ? 'md-body md-only' : 'md-body md-' + mode}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && mode === 'preview') {
            e.preventDefault()
            e.stopPropagation()
            switchTo('split')
          }
        }}
      >
        <textarea
          {...props}
          tabIndex={mode === 'preview' ? -1 : props.tabIndex}
          onFocus={(e) => {
            if (mode === 'preview') setLayout('split')
            props.onFocus?.(e)
          }}
          onScroll={(e) => {
            syncScroll()
            props.onScroll?.(e)
          }}
          value={value}
          onChange={(e) => change(e.target.value)}
          onPaste={(e) => {
            const raw = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
            const el = e.currentTarget
            const prefix = value.slice(0, el.selectionStart),
              suffix = value.slice(el.selectionEnd)
            if (!raw || (el.maxLength >= 0 && raw.length > el.maxLength) || insideFence(prefix)) return
            const table = clipboardTable(raw)
            if (!table && !hasMarkdownTable(raw)) return
            const insertion =
              (prefix && !prefix.endsWith('\n') ? '\n\n' : '') +
              (table || raw) +
              (suffix && !suffix.startsWith('\n') ? '\n\n' : '')
            const next = prefix + insertion + suffix
            if (el.maxLength >= 0 && next.length > el.maxLength) return
            e.preventDefault()
            change(next)
            if (table) setConverted({ before: prefix + raw + suffix, after: next })
            if (layout !== 'source') setLayout('split')
            const caret = prefix.length + insertion.length
            requestAnimationFrame(() => {
              if (el.value === next) el.setSelectionRange(caret, caret)
            })
          }}
        />
        {mode !== 'source' && (
          <div
            className="md-preview"
            ref={preview}
            id={previewId}
            tabIndex={0}
            role="region"
            aria-label="Markdown 미리보기"
          >
            <RichText text={draft} prompt />
          </div>
        )}
      </div>
    </div>
  )
}
