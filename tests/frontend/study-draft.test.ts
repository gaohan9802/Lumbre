import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeStudyDraft, encodeStudyDraft, studyDraftKey } from '../../src/components/study/study-draft'

const note = { id: 'note-one', updated_at: '2026-11-28T10:00:00.000Z', title: '草稿', tags: [], pinned: false, archived: false, blocks: [{ id: 'body', type: 'markdown', content: '没来得及保存' }] }

test('a study draft round trips under its note-specific key', () => {
  const encoded = encodeStudyDraft(note, '2026-11-28T10:00:01.000Z')
  assert.equal(studyDraftKey(note.id), 'lumbre-study-draft:note-one')
  assert.deepEqual(decodeStudyDraft<typeof note>(encoded, note.id), {
    version: 1,
    saved_at: '2026-11-28T10:00:01.000Z',
    base_updated_at: note.updated_at,
    note,
  })
})

test('corrupt and cross-note drafts are ignored', () => {
  assert.equal(decodeStudyDraft('{', note.id), null)
  assert.equal(decodeStudyDraft(encodeStudyDraft(note), 'another-note'), null)
})
