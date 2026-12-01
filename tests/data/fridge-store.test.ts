import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'

const root = mkdtempSync(path.join(tmpdir(), 'lumbre-fridge-'))
process.env.DATA_DIR = root

let fridge: typeof import('../../src/server/data/repositories/fridge')
let runtime: typeof import('../../src/server/tool-runtime')

before(async () => {
  fridge = await import('../../src/server/data/repositories/fridge')
  runtime = await import('../../src/server/tool-runtime')
})
after(() => rmSync(root, { recursive: true, force: true }))

test('fridge groups food and keeps eaten items as crossed-out history', async () => {
  const apple = fridge.addFridgeItem('苹果', 'fruit')
  fridge.addFridgeItem('鸡蛋', 'protein')
  assert.equal(fridge.toggleFridgeItem(apple.id).consumed, true)
  assert.deepEqual(fridge.listFridgeItems(false).map(item => item.name), ['鸡蛋'])
  assert.equal(fridge.toggleFridgeItem(apple.id).consumed, false)

  const tool = JSON.parse(await runtime.executeRegisteredToolHandler('read_fridge', {}))
  assert.equal(tool.total, 2)
  assert.deepEqual(tool.categories.map((category: any) => category.label), ['水果', '肉蛋奶'])
  fridge.toggleFridgeItem(apple.id)
  assert.equal(fridge.clearConsumedFridgeItems(), 1)
  assert.deepEqual(fridge.listFridgeItems().map(item => item.name), ['鸡蛋'])
})

test('fridge rejects empty names, unknown categories and missing items', () => {
  assert.throws(() => fridge.addFridgeItem(' ', 'fruit'), /不能为空/)
  assert.throws(() => fridge.addFridgeItem('神秘食材', 'unknown'), /分类无效/)
  assert.throws(() => fridge.toggleFridgeItem('../missing'))
  assert.throws(() => fridge.toggleFridgeItem('missing'), /不存在/)
})
