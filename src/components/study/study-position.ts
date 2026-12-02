type Field = { id: string }
type Section = { id: string; field_id: string }

export function resolveStudyPosition(
  raw: string | null,
  legacyFieldId: string | null,
  fields: Field[],
  sections: Section[],
  currentFieldId: string | null,
  currentSectionId: string | null,
) {
  let remembered: { fieldId?: string; sectionId?: string } = {}
  try {
    const parsed = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object') remembered = parsed
  } catch {}
  const fieldId = fields.some(field => field.id === currentFieldId) ? currentFieldId
    : fields.some(field => field.id === remembered.fieldId) ? remembered.fieldId!
      : fields.some(field => field.id === legacyFieldId) ? legacyFieldId!
        : fields[0]?.id || null
  const sectionId = sections.some(section => section.id === currentSectionId && section.field_id === fieldId) ? currentSectionId
    : sections.some(section => section.id === remembered.sectionId && section.field_id === fieldId) ? remembered.sectionId!
      : null
  return { fieldId, sectionId }
}
