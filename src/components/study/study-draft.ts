type DraftNote = { id: string; updated_at: string; blocks: unknown[] }

export type StudyDraft<T extends DraftNote> = {
  version: 1
  saved_at: string
  base_updated_at: string
  note: T
}

export const studyDraftKey = (id: string) => `lumbre-study-draft:${id}`

export function encodeStudyDraft<T extends DraftNote>(note: T, savedAt = new Date().toISOString()): string {
  return JSON.stringify({ version: 1, saved_at: savedAt, base_updated_at: note.updated_at, note })
}

export function decodeStudyDraft<T extends DraftNote>(raw: string | null, id: string): StudyDraft<T> | null {
  if (!raw) return null
  try {
    const draft = JSON.parse(raw) as Partial<StudyDraft<T>>
    if (draft.version !== 1 || typeof draft.saved_at !== 'string' || typeof draft.base_updated_at !== 'string') return null
    const note = draft.note as Record<string, unknown> | undefined
    if (!note || note.id !== id || typeof note.updated_at !== 'string' || typeof note.title !== 'string') return null
    if (!Array.isArray(note.tags) || !note.tags.every(tag => typeof tag === 'string') || !Array.isArray(note.blocks)) return null
    if (typeof note.pinned !== 'boolean' || typeof note.archived !== 'boolean') return null
    return draft as StudyDraft<T>
  } catch { return null }
}
