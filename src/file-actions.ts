export type FileAction = 'reveal' | 'open' | 'choose'
const documents = new Set(
  'txt md markdown log csv tsv json xml yaml yml pdf rtf doc docx xls xlsx ppt pptx odt ods odp hwp hwpx hwt hcell show png jpg jpeg gif bmp webp heic tif tiff avif mp3 wav m4a flac mp4 m4v mov avi webm mkv'.split(
    ' '
  )
)
const sources = new Set(
  'ts tsx js jsx mjs cjs css scss html htm svg ini toml sql py ipynb r rs go java kt c cpp h hpp cs vue svelte sh ps1 bat cmd diff patch'.split(
    ' '
  )
)
export function openMode(path: string) {
  const suffix =
    path
      .split(/[\\/]/)
      .at(-1)
      ?.match(/\.([a-z0-9]+)$/i)?.[1]
      ?.toLowerCase() || ''
  return documents.has(suffix) ? 'document' : sources.has(suffix) ? 'text' : 'restricted'
}
