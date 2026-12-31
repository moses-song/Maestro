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

export function insideFence(text: string) {
  let fence = ''
  for (const line of text.split('\n')) {
    const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line)
    if (!match) continue
    if (!fence) fence = match[1]
    else if (match[1].startsWith(fence) && !match[2].trim()) fence = ''
  }
  return !!fence
}

export function hasMarkdownTable(text: string) {
  return /^[^|\n]*\|[^\n]*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*\|[ \t]*:?-+:?[ \t]*(?:\||$)/m.test(text)
}

// This only selects the initial layout. React Markdown + GFM parses the draft.
export function hasMarkdown(text: string) {
  return (
    hasMarkdownTable(text) ||
    /^ {0,3}(?:#{1,6}[ \t]+\S|[-+*][ \t]+\S|\d+[.)][ \t]+\S|>[ \t]?\S|\x60{3}|~{3}|(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*$)/m.test(
      text
    ) ||
    /(\*\*|__|~~|\x60)[^\n]+?\1|\[[^[\]\n]+\]\([^)]+\)|(?:^|\s)([*_])[^*_\n]+\2/.test(text)
  )
}
