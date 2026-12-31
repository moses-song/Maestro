import { memo, useLayoutEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { Editor } from '@tiptap/core'
import { Slice } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { extensions, literalPrompt, parsePrompt, promptLimit, promptText } from './prompt-markdown.ts'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import gfm from 'remark-gfm'
import type { Message } from './types.ts'
import { fileFor, InlineFile } from './FileLinks.tsx'
import { clipboardTable, hasMarkdown } from './markdown-table.ts'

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
type EditorProps = {
  ref?: Ref<HTMLElement>
  id?: string
  label?: string
  'aria-label'?: string
  placeholder: string
  disabled?: boolean
  value: string
  onValue: (text: string) => void
  onSend?: () => void
}

function documentFor(editor: Editor, text: string) {
  try {
    const doc = editor.schema.nodeFromJSON(parsePrompt(text))
    doc.check()
    return doc
  } catch {
    return editor.schema.nodeFromJSON(literalPrompt(text))
  }
}

function pasteText(editor: Editor, text: string) {
  const { state, view } = editor
  const { $from } = state.selection
  if (
    $from.parent.type.spec.code ||
    editor.isActive('code') ||
    (!text.includes('\n') && !hasMarkdown(text))
  ) {
    view.dispatch(state.tr.insertText(text).scrollIntoView())
    return
  }
  const doc = documentFor(editor, text)
  const inline = doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph'
  const fragment = inline ? doc.firstChild!.content : doc.content
  const tr = state.tr.replaceSelection(new Slice(fragment, 0, 0))
  // Keep the source of an intact paste, including path separators, table spacing
  // and code fences. Edits after the paste serialize the updated document.
  if (editor.isEmpty && $from.depth === 1 && $from.parent.type.name === 'paragraph')
    tr.setMeta('promptSource', text)
  view.dispatch(tr.scrollIntoView())
}

function nextParagraph(editor: Editor) {
  const { $from } = editor.state.selection
  const fence = /^(`{3}|~{3})([\w+-]*)$/.exec($from.parent.textContent)
  if (fence && $from.parent.type.name === 'paragraph' && $from.parentOffset === $from.parent.content.size) {
    editor
      .chain()
      .deleteRange({ from: $from.start(), to: $from.end() })
      .setCodeBlock({ language: fence[2] })
      .run()
    return
  }
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === 'tableRow') {
      const table = $from.node(depth - 1)
      if ($from.node(depth) === table.lastChild && !$from.node(depth).textContent && table.childCount > 1) {
        // Leave the table on an empty final row, just like an empty list item.
        const { state, view } = editor
        const tr = state.tr.delete($from.before(depth), $from.after(depth))
        const end = tr.mapping.map($from.after(depth - 1))
        tr.insert(end, state.schema.nodes.paragraph.create())
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end + 1)).scrollIntoView())
        return
      }
      // Place the caret in the first paragraph of the row just inserted.
      editor
        .chain()
        .addRowAfter()
        .setTextSelection($from.after(depth) + 3)
        .run()
      return
    }
  }
  // Use the editor's contextual Enter (lists, empty item, quote, code, heading).
  editor.commands.enter()
}

export function PromptEditor(props: EditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const instance = useRef<Editor | null>(null)
  const latest = useRef(props)
  const sentValue = useRef<string | undefined>(undefined)
  const [converted, setConverted] = useState<{ previous: EditorState; raw: string }>()
  const [pasteError, setPasteError] = useState('')
  useLayoutEffect(() => {
    latest.current = props
  })
  useLayoutEffect(() => {
    const editor = new Editor({
      element: host.current!,
      extensions,
      injectCSS: false,
      enablePasteRules: false,
      editorProps: {
        attributes: { class: 'rich prompt-input', role: 'textbox', 'aria-multiline': 'true' },
        handleDOMEvents: {
          paste(view, event) {
            if (!view.editable) return false
            event.preventDefault()
            const raw = event.clipboardData?.getData('text/plain').replace(/\r\n?/g, '\n')
            if (!raw) return true
            if (raw.length > promptLimit) {
              setPasteError('붙여 넣을 내용이 32,000자를 넘습니다. 나누어 입력해 주세요.')
              return true
            }
            const previous = view.state
            const table =
              editor.isActive('codeBlock') || editor.isActive('code') || editor.isActive('table')
                ? undefined
                : clipboardTable(raw)
            pasteText(editor, table ?? raw)
            if (table) setConverted({ previous, raw })
            return true
          },
          drop(_view, event) {
            // Never insert arbitrary HTML/files from a drag into the prompt.
            event.preventDefault()
            return true
          },
        },
      },
      onUpdate: ({ editor, transaction }) => {
        const text = transaction.getMeta('promptSource') ?? promptText(editor.getJSON())
        sentValue.current = text
        setPasteError('')
        setConverted(undefined)
        latest.current.onValue(text)
      },
    })
    instance.current = editor
    return () => {
      editor.destroy()
      instance.current = null
      sentValue.current = undefined
    }
  }, [])
  useImperativeHandle(props.ref, () => instance.current!.view.dom, [])
  useLayoutEffect(() => {
    const editor = instance.current!
    if (props.value === sentValue.current) return
    // Draft restore, review choice insertion and successful submission are
    // external changes. Reset undo history so a sent prompt cannot reappear.
    const doc = documentFor(editor, props.value)
    editor.view.updateState(
      EditorState.create({
        doc,
        plugins: editor.state.plugins,
        selection: TextSelection.atEnd(doc),
      })
    )
    sentValue.current = props.value
    setConverted(undefined)
    setPasteError('')
  }, [props.value])
  useLayoutEffect(() => {
    const editor = instance.current!
    editor.setEditable(!props.disabled, false)
    const el = editor.view.dom
    if (props.id) el.id = props.id
    el.setAttribute('aria-label', props.label || props['aria-label'] || '업무 지시')
    el.setAttribute('aria-disabled', String(!!props.disabled))
    el.setAttribute('aria-placeholder', props.placeholder)
  }, [props.id, props.label, props['aria-label'], props.placeholder, props.disabled])
  const tooLong = props.value.length > promptLimit
  return (
    <div
      className="prompt-editor"
      data-empty={!props.value}
      onKeyDownCapture={(event) => {
        const editor = instance.current
        if (
          !editor ||
          !editor.view.dom.contains(event.target as Node) ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          editor.view.composing ||
          props.disabled
        )
          return
        if (event.key === 'Escape') {
          event.stopPropagation()
          return
        }
        if (event.key !== 'Enter') return
        if (event.shiftKey) {
          event.preventDefault()
          event.stopPropagation()
          nextParagraph(editor)
        } else if (props.onSend || event.ctrlKey || event.metaKey) {
          event.preventDefault()
          event.stopPropagation()
          if (tooLong || !props.value.trim() || event.repeat) return
          if (props.onSend) props.onSend()
          else event.currentTarget.closest('form')?.requestSubmit()
        }
      }}
    >
      {props.label && (
        <label htmlFor={props.id} onClick={() => instance.current?.view.focus()}>
          {props.label}
        </label>
      )}
      <div ref={host} />
      {converted && (
        <button
          className="text-btn"
          type="button"
          disabled={props.disabled}
          onClick={() => {
            const editor = instance.current!
            editor.view.updateState(converted.previous)
            editor.view.dispatch(editor.state.tr.insertText(converted.raw).scrollIntoView())
            editor.view.focus()
          }}
        >
          표 변환 취소
        </button>
      )}
      {(pasteError || tooLong) && (
        <small role="alert">{tooLong ? '32,000자 이내로 줄여 주세요.' : pasteError}</small>
      )}
    </div>
  )
}
