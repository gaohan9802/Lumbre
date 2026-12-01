export interface FridgeCategory {
  id: string
  name: string
  created_at: string
  updated_at: string
}

const LEGACY_CATEGORY_NAMES: Record<string, string> = {
  fruit: '水果', vegetable: '蔬菜', protein: '肉蛋奶', staple: '主食',
  drink: '饮料', seasoning: '调味', other: '其他',
}

export function legacyFridgeCategoryName(id: string) {
  return LEGACY_CATEGORY_NAMES[id] || id
}
