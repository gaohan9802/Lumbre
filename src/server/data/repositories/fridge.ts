import { randomUUID } from 'node:crypto'
import { isFridgeCategory, type FridgeCategory } from '@/lib/fridge'
import { getDataDir } from '../config'
import { readJsonFile, updateJsonFile } from '../json-file'
import { assertIdentifier, resolveDataPath } from '../safe-path'

export interface FridgeItem {
  id: string
  name: string
  category: FridgeCategory
  consumed: boolean
  created_at: string
  updated_at: string
  consumed_at?: string
}

interface FridgeData { items: FridgeItem[] }

const FILE = resolveDataPath(getDataDir(), 'fridge', 'items.json')
const ID = /^[A-Za-z0-9_-]{1,128}$/
const validData = (value: unknown): value is FridgeData => !!value && typeof value === 'object'
  && Array.isArray((value as FridgeData).items)
  && (value as FridgeData).items.every(item => !!item && typeof item.id === 'string'
    && typeof item.name === 'string' && isFridgeCategory(item.category) && typeof item.consumed === 'boolean')
const options = { fallback: (): FridgeData => ({ items: [] }), fallbackOnInvalid: true, validate: validData }

export function listFridgeItems(includeConsumed = true): FridgeItem[] {
  return readJsonFile(FILE, options).items.filter(item => includeConsumed || !item.consumed)
}

export function addFridgeItem(nameValue: unknown, categoryValue: unknown): FridgeItem {
  const name = String(nameValue || '').trim().slice(0, 60)
  if (!name) throw new Error('食材名称不能为空')
  if (!isFridgeCategory(categoryValue)) throw new Error('食材分类无效')
  const at = new Date().toISOString()
  const item: FridgeItem = {
    id: randomUUID(), name, category: categoryValue, consumed: false,
    created_at: at, updated_at: at,
  }
  updateJsonFile(FILE, options, data => ({ ...data, items: [...data.items, item] }))
  return item
}

export function toggleFridgeItem(idValue: unknown): FridgeItem {
  const id = assertIdentifier(String(idValue || ''), ID, 'fridge item id')
  let saved!: FridgeItem
  updateJsonFile(FILE, options, data => {
    const item = data.items.find(candidate => candidate.id === id)
    if (!item) throw new Error('食材不存在')
    item.consumed = !item.consumed
    item.updated_at = new Date().toISOString()
    item.consumed_at = item.consumed ? item.updated_at : undefined
    saved = item
    return data
  })
  return saved
}

export function clearConsumedFridgeItems(): number {
  let removed = 0
  updateJsonFile(FILE, options, data => {
    const items = data.items.filter(item => !item.consumed)
    removed = data.items.length - items.length
    return removed ? { ...data, items } : undefined
  })
  return removed
}
