import assert from 'node:assert/strict'
import test from 'node:test'
import { insertBlockAtCursor, type EditorBlock } from '../../src/components/study/editor-blocks'

const text = (id: string, content: string): EditorBlock => ({ id, type: 'markdown', content })
const image: EditorBlock = { id: 'image', type: 'image' }

test('an image is inserted at the caret without losing surrounding text', () => {
  const blocks = insertBlockAtCursor([text('body', '上半段下半段')], { blockId: 'body', offset: 3 }, image, content => text('tail', content))
  assert.deepEqual(blocks, [text('body', '上半段'), image, text('tail', '下半段')])
})

test('caret boundaries and a missing editor have predictable insertion positions', () => {
  assert.deepEqual(insertBlockAtCursor([text('body', '正文')], { blockId: 'body', offset: 0 }, image, content => text('tail', content)), [image, text('body', '正文')])
  assert.deepEqual(insertBlockAtCursor([text('body', '正文')], { blockId: 'body', offset: 2 }, image, content => text('tail', content)), [text('body', '正文'), image])
  assert.deepEqual(insertBlockAtCursor([text('body', '正文')], null, image, content => text('tail', content)), [text('body', '正文'), image])
})
