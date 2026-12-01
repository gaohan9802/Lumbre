import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../../src/components/fridge/FridgeView.tsx', import.meta.url), 'utf8')
const chat = readFileSync(new URL('../../src/components/chat/ChatView.tsx', import.meta.url), 'utf8')

test('small fridge uses receipt groups, checkboxes and one chat share card', () => {
  assert.match(source, /receipt-ticket/)
  assert.match(source, /FRIDGE_CATEGORIES\.map/)
  assert.match(source, /aria-label=\{`\$\{item\.consumed \? '恢复' : '吃掉'\}/)
  assert.match(source, /shareToChat\(\{/)
  assert.match(source, /items: active\.map/)
  assert.match(source, /清掉已吃完/)
  assert.match(chat, /aria-label="打开小冰箱"/)
  assert.match(chat, /<FridgeView onShared=/)
})
