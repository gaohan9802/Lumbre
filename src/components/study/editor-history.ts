export type UndoGroup = { key: string; at: number } | null

export function rememberUndo<T>(stack: T[], current: T, key: string | undefined, group: UndoGroup, at = Date.now(), limit = 30) {
  const grouped = !!key && group?.key === key && at - group.at <= 1_000
  return {
    stack: grouped ? stack : [...stack.slice(-(limit - 1)), current],
    group: key ? { key, at } : null,
  }
}
