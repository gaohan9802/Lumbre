export type EditorBlock = { id: string; type: string; content?: string }

export function insertBlockAtCursor<T extends EditorBlock>(
  blocks: T[],
  point: { blockId: string; offset: number } | null,
  inserted: T,
  markdown: (content: string) => T,
): T[] {
  const index = point ? blocks.findIndex(block => block.id === point.blockId) : -1
  const source = blocks[index]
  if (!source || source.type !== 'markdown' || typeof source.content !== 'string') return [...blocks, inserted]

  const offset = Math.max(0, Math.min(source.content.length, point!.offset))
  if (offset === 0) return [...blocks.slice(0, index), inserted, source, ...blocks.slice(index + 1)]
  if (offset === source.content.length) return [...blocks.slice(0, index + 1), inserted, ...blocks.slice(index + 1)]

  return [
    ...blocks.slice(0, index),
    { ...source, content: source.content.slice(0, offset) },
    inserted,
    markdown(source.content.slice(offset)),
    ...blocks.slice(index + 1),
  ]
}
