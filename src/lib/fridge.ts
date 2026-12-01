export const FRIDGE_CATEGORIES = [
  { id: 'fruit', label: '水果' },
  { id: 'vegetable', label: '蔬菜' },
  { id: 'protein', label: '肉蛋奶' },
  { id: 'staple', label: '主食' },
  { id: 'drink', label: '饮料' },
  { id: 'seasoning', label: '调味' },
  { id: 'other', label: '其他' },
] as const

export type FridgeCategory = typeof FRIDGE_CATEGORIES[number]['id']

export function isFridgeCategory(value: unknown): value is FridgeCategory {
  return FRIDGE_CATEGORIES.some(category => category.id === value)
}
