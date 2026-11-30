import assert from 'node:assert/strict'
import test from 'node:test'
import { rememberUndo } from '../../src/components/study/editor-history'

test('typing is grouped while structural edits remain separate undo steps', () => {
  const first = rememberUndo<string>([], '初稿', 'body', null, 1_000)
  const grouped = rememberUndo(first.stack, '初稿一', 'body', first.group, 1_500)
  const later = rememberUndo(grouped.stack, '初稿二', 'body', grouped.group, 3_000)
  const removed = rememberUndo(later.stack, '删除前', undefined, later.group, 3_100)

  assert.deepEqual(first.stack, ['初稿'])
  assert.deepEqual(grouped.stack, ['初稿'])
  assert.deepEqual(later.stack, ['初稿', '初稿二'])
  assert.deepEqual(removed.stack, ['初稿', '初稿二', '删除前'])
})
