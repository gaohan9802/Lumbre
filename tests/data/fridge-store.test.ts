import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  assert.deepEqual(fridge.readFridge().categories, [])
  const fruit = fridge.addFridgeCategory('想吃的水果')
  const protein = fridge.addFridgeCategory('早餐那一格')
  const apple = fridge.addFridgeItem('苹果', fruit.id)
  fridge.addFridgeItem('鸡蛋', protein.id)
  assert.equal(fridge.toggleFridgeItem(apple.id).consumed, true)
  assert.deepEqual(fridge.listFridgeItems(false).map(item => item.name), ['鸡蛋'])
  assert.equal(fridge.toggleFridgeItem(apple.id).consumed, false)

  const tool = JSON.parse(await runtime.executeRegisteredToolHandler('read_fridge', {}))
  assert.equal(tool.total, 2)
  assert.deepEqual(tool.categories.map((category: any) => category.label), ['想吃的水果', '早餐那一格'])
  assert.equal(fridge.renameFridgeCategory(protein.id, '每天早餐').name, '每天早餐')
  assert.throws(() => fridge.deleteFridgeCategory(protein.id), /先清空/)
  fridge.toggleFridgeItem(apple.id)
  assert.equal(fridge.clearConsumedFridgeItems(), 1)
  assert.deepEqual(fridge.listFridgeItems().map(item => item.name), ['鸡蛋'])
})

test('fridge rejects empty names, unknown categories and missing items', () => {
  assert.throws(() => fridge.addFridgeCategory(' '), /不能为空/)
  const empty = fridge.addFridgeCategory('可以删掉')
  assert.throws(() => fridge.addFridgeCategory('可以删掉'), /同名/)
  fridge.deleteFridgeCategory(empty.id)
  assert.throws(() => fridge.addFridgeItem(' ', 'missing'), /不能为空/)
  assert.throws(() => fridge.addFridgeItem('神秘食材', 'unknown'), /分区无效/)
  assert.throws(() => fridge.toggleFridgeItem('../missing'))
  assert.throws(() => fridge.toggleFridgeItem('missing'), /不存在/)
})

test('legacy fixed categories keep their items without recreating unused presets', () => {
  const dir = path.join(root, 'fridge')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'items.json'), JSON.stringify({ items: [{
    id: 'legacy-apple', name: '苹果', category: 'fruit', consumed: false,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  }] }))
  const legacy = fridge.readFridge()
  assert.deepEqual(legacy.categories.map(category => category.name), ['水果'])
  assert.deepEqual(legacy.items.map(item => item.name), ['苹果'])
  fridge.addFridgeCategory('冷冻层')
  assert.deepEqual(fridge.readFridge().categories.map(category => category.name), ['水果', '冷冻层'])
})
