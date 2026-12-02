import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../../src/components/fridge/FridgeView.tsx', import.meta.url), 'utf8')
const chat = readFileSync(new URL('../../src/components/chat/ChatView.tsx', import.meta.url), 'utf8')

test('small fridge uses one vertical page of custom groups, checkboxes and one chat share card', () => {
  assert.match(source, /chat-theme-surface/)
  assert.doesNotMatch(source, /receipt-ticket|FRIDGE_CATEGORIES/)
  assert.doesNotMatch(source, /overflow-x-auto/)
  assert.match(source, /categories\.map\(category =>/)
  assert.match(source, /void add\(category\.id\)/)
  assert.match(source, /addCategory/)
  assert.match(source, /renameCategory/)
  assert.match(source, /deleteCategory/)
  assert.match(source, /这里不会替你预设分类/)
  assert.match(source, /aria-label=\{`\$\{item\.consumed \? '恢复' : '吃掉'\}/)
  assert.match(source, /shareToChat\(\{/)
  assert.match(source, /items: active\.map/)
  assert.match(source, /清掉已吃完/)
  assert.match(chat, /aria-label="打开小冰箱"/)
  assert.match(chat, /<FridgeView onShared=/)
})
