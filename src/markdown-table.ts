// Preserve free text, code and irregular rows. Only rectangular tabular text
// gets converted, and never inside a fenced code block.
export function clipboardTable(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
  if (lines.length < 2 || !lines[0].includes('\t') || lines.some((l) => !l.trim())) return
  const rows = lines.map((line) => line.split('\t'))
  const width = rows[0].length
  if (
    width < 2 ||
    rows.every((row) => !row[0].trim()) ||
    rows.some((row) => row.length !== width || row.some((cell) => /^"|"$/.test(cell)))
  )
    return
  const result = rows.map(
    (row) => '| ' + row.map((cell) => cell.trim().replace(/[\\|]/g, '\\$&')).join(' | ') + ' |'
  )
  result.splice(1, 0, '| ' + Array(width).fill('---').join(' | ') + ' |')
  return result.join('\n')
}

export function hasMarkdownTable(text: string) {
  return /^[^|\n]*\|[^\n]*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*\|[ \t]*:?-+:?[ \t]*(?:\||$)/m.test(text)
}

// Plain prompts, including file paths and review choices, must round trip literally.
export function hasMarkdown(text: string) {
  return (
    hasMarkdownTable(text) ||
    /^ {0,3}(?:#{1,6}[ \t]+\S|[-+*][ \t]+\S|\d+[.)][ \t]+\S|>[ \t]?\S|\x60{3}|~{3}|(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*$)/m.test(
      text
    ) ||
    /(\*\*|__|~~|\x60)[^\n]+?\1|\[[^[\]\n]+\]\([^)]+\)|(?:^|\s)([*_])[^*_\n]+\2/.test(text)
  )
}
