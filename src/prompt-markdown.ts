import { Extension, textInputRule, type JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { MarkdownManager } from '@tiptap/markdown'
import { hasMarkdown } from './markdown-table.ts'

export const promptLimit = 32000
// Input rules only run on typing. Keep pasted code, restored drafts and
// Markdown code spans/blocks literal, and allow Backspace to undo the rule.
const arrows = Extension.create({
  name: 'promptArrows',
  addInputRules() {
    return [
      textInputRule({ find: /(?<![-=])->$/, replace: '→' }),
      textInputRule({ find: /(?<![-=])=>$/, replace: '⇒' }),
    ]
  },
})
export const extensions = [
  arrows,
  StarterKit.configure({
    trailingNode: false,
    underline: false,
    link: {
      autolink: false,
      linkOnPaste: false,
      openOnClick: false,
      isAllowedUri: (href) => /^https?:\/\//i.test(href),
    },
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit,
]
const markdown = new MarkdownManager({ extensions, markedOptions: { gfm: true, breaks: true } })
// This is a prompt. Keep pasted HTML and image references as text, never as
// active DOM or a network request. Plain URLs should stay exactly as written.
markdown.instance.use({
  tokenizer: { html: () => undefined, tag: () => undefined, url: () => undefined },
  extensions: [
    {
      name: 'promptImage',
      level: 'inline',
      tokenizer(src) {
        if (src.startsWith('![')) return { type: 'text', raw: '![', text: '![' }
      },
    },
  ],
})

export function literalPrompt(value: string): JSONContent {
  const content: JSONContent[] = []
  for (const [i, line] of value.split('\n').entries()) {
    if (i) content.push({ type: 'hardBreak' })
    if (line) content.push({ type: 'text', text: line })
  }
  return { type: 'doc', content: [{ type: 'paragraph', content }] }
}

// Preserve plain commands, Windows paths and review choices. Markdown
// serializers would otherwise escape backslashes, underscores and arrows.
export function parsePrompt(value: string): JSONContent {
  if (hasMarkdown(value)) {
    try {
      const doc = markdown.parse(value)
      if (doc.content?.length) return doc
    } catch {
      // Invalid Markdown still has to be editable.
    }
  }
  return literalPrompt(value)
}

export function promptText(doc: JSONContent) {
  return (doc.content ?? [])
    .map((block) => {
      if (block.type === 'paragraph' && !block.content?.some((n) => n.marks?.length)) {
        return (block.content ?? []).map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? ''))).join('')
      }
      return markdown.serialize({ type: 'doc', content: [block] }).trim()
    })
    .join('\n\n')
}
