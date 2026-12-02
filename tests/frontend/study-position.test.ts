import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveStudyPosition } from '../../src/components/study/study-position'

const fields = [{ id: 'japanese' }, { id: 'math' }]
const sections = [{ id: 'grammar', field_id: 'japanese' }, { id: 'functions', field_id: 'math' }]

test('study position restores the last valid field and child page', () => {
  assert.deepEqual(resolveStudyPosition(JSON.stringify({ fieldId: 'math', sectionId: 'functions' }), null, fields, sections, null, null), { fieldId: 'math', sectionId: 'functions' })
  assert.deepEqual(resolveStudyPosition(JSON.stringify({ fieldId: 'math', sectionId: 'grammar' }), null, fields, sections, null, null), { fieldId: 'math', sectionId: null })
})

test('current and legacy study positions remain compatible', () => {
  assert.deepEqual(resolveStudyPosition(null, 'math', fields, sections, null, null), { fieldId: 'math', sectionId: null })
  assert.deepEqual(resolveStudyPosition('{broken', 'missing', fields, sections, 'japanese', 'grammar'), { fieldId: 'japanese', sectionId: 'grammar' })
  assert.deepEqual(resolveStudyPosition('null', 'missing', fields, sections, null, null), { fieldId: 'japanese', sectionId: null })
})
