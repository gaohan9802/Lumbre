import { randomUUID } from 'node:crypto'
import { legacyFridgeCategoryName, type FridgeCategory } from '@/lib/fridge'
import { getDataDir } from '../config'
import { readJsonFile, updateJsonFile } from '../json-file'
import { assertIdentifier, resolveDataPath } from '../safe-path'

export interface FridgeItem {
  id: string
  name: string
  category: string
  consumed: boolean
  created_at: string
  updated_at: string
  consumed_at?: string
}

interface FridgeData { categories?: FridgeCategory[]; items: FridgeItem[] }

const FILE = resolveDataPath(getDataDir(), 'fridge', 'items.json')
const ID = /^[A-Za-z0-9_-]{1,128}$/
const CATEGORY_ID = /^[A-Za-z0-9_-]{1,128}$/
const validData = (value: unknown): value is FridgeData => !!value && typeof value === 'object'
  && Array.isArray((value as FridgeData).items)
  && ((value as FridgeData).categories === undefined || (Array.isArray((value as FridgeData).categories)
    && (value as FridgeData).categories!.every(category => !!category && CATEGORY_ID.test(category.id)
      && typeof category.name === 'string')))
  && (value as FridgeData).items.every(item => !!item && typeof item.id === 'string'
    && typeof item.name === 'string' && CATEGORY_ID.test(item.category) && typeof item.consumed === 'boolean')
const options = { fallback: (): FridgeData => ({ categories: [], items: [] }), fallbackOnInvalid: true, validate: validData }

function normalized(data: FridgeData): Required<FridgeData> {
  const categories = [...(data.categories || [])]
  const known = new Set(categories.map(category => category.id))
  for (const item of data.items) {
    if (known.has(item.category)) continue
    const at = item.created_at || new Date().toISOString()
    categories.push({ id: item.category, name: legacyFridgeCategoryName(item.category), created_at: at, updated_at: at })
    known.add(item.category)
  }
  return { categories, items: data.items }
}

export function readFridge(includeConsumed = true) {
  const data = normalized(readJsonFile(FILE, options))
  return { ...data, items: data.items.filter(item => includeConsumed || !item.consumed) }
}

export function listFridgeItems(includeConsumed = true): FridgeItem[] {
  return readFridge(includeConsumed).items
}

export function addFridgeCategory(nameValue: unknown): FridgeCategory {
  const name = String(nameValue || '').trim().slice(0, 24)
  if (!name) throw new Error('分区名称不能为空')
  const at = new Date().toISOString()
  const category: FridgeCategory = { id: randomUUID(), name, created_at: at, updated_at: at }
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
    if (data.categories.some(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('已经有同名分区')
    return { ...data, categories: [...data.categories, category] }
  })
  return category
}

export function renameFridgeCategory(idValue: unknown, nameValue: unknown): FridgeCategory {
  const id = assertIdentifier(String(idValue || ''), CATEGORY_ID, 'fridge category id')
  const name = String(nameValue || '').trim().slice(0, 24)
  if (!name) throw new Error('分区名称不能为空')
  let saved!: FridgeCategory
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
    const category = data.categories.find(item => item.id === id)
    if (!category) throw new Error('分区不存在')
    if (data.categories.some(item => item.id !== id && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('已经有同名分区')
    category.name = name
    category.updated_at = new Date().toISOString()
    saved = category
    return data
  })
  return saved
}

export function deleteFridgeCategory(idValue: unknown): void {
  const id = assertIdentifier(String(idValue || ''), CATEGORY_ID, 'fridge category id')
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
    if (!data.categories.some(item => item.id === id)) throw new Error('分区不存在')
    if (data.items.some(item => item.category === id)) throw new Error('请先清空这个分区里的食材')
    return { ...data, categories: data.categories.filter(item => item.id !== id) }
  })
}

export function addFridgeItem(nameValue: unknown, categoryValue: unknown): FridgeItem {
  const name = String(nameValue || '').trim().slice(0, 60)
  if (!name) throw new Error('食材名称不能为空')
  const category = assertIdentifier(String(categoryValue || ''), CATEGORY_ID, 'fridge category id')
  const at = new Date().toISOString()
  const item: FridgeItem = {
    id: randomUUID(), name, category, consumed: false,
    created_at: at, updated_at: at,
  }
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
    if (!data.categories.some(candidate => candidate.id === category)) throw new Error('食材分区无效')
    return { ...data, items: [...data.items, item] }
  })
  return item
}

export function toggleFridgeItem(idValue: unknown): FridgeItem {
  const id = assertIdentifier(String(idValue || ''), ID, 'fridge item id')
  let saved!: FridgeItem
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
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
  updateJsonFile(FILE, options, raw => {
    const data = normalized(raw)
    const items = data.items.filter(item => !item.consumed)
    removed = data.items.length - items.length
    return removed ? { ...data, items } : undefined
  })
  return removed
}
