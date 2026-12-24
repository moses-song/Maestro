// Convert Markdown destinations, Windows file URLs and Codex line references to a common local path.
export function localReference(raw: string, link = true): string | undefined {
  if (!raw || raw.length > 4096) return
  let path = raw.trim()
  if (link) {
    path = path.split(/[?#]/, 1)[0]
    try {
      path = decodeURIComponent(path)
    } catch {
      return
    }
  }
  path = path
    .replaceAll('\\', '/')
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
    .replace(/^\/(?=[a-z]:\/)/i, '')
    .replace(/(?:#L\d+(?::\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)$/i, '')
  if (
    !path ||
    path.startsWith('//') ||
    /[\x00-\x1f"<>|?*]/.test(path) ||
    path.replace(/^[a-z]:\//i, '').includes(':')
  )
    return
  return path
}
