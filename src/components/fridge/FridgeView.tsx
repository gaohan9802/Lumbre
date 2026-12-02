'use client'

import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Check, MoreHorizontal, Pencil, Plus, Refrigerator, Share2, Trash2, X } from 'lucide-react'
import { fridge as fridgeApi } from '@/lib/api'
import type { FridgeCategory } from '@/lib/fridge'
import { shareToChat } from '@/lib/share'

interface FridgeItem {
  id: string
  name: string
  category: string
  consumed: boolean
  created_at: string
  updated_at: string
}

export function FridgeView({ onShared }: { onShared?: () => void }) {
  const [categories, setCategories] = useState<FridgeCategory[]>([])
  const [items, setItems] = useState<FridgeItem[]>([])
  const [itemDrafts, setItemDrafts] = useState<Record<string, string>>({})
  const [categoryDraft, setCategoryDraft] = useState('')
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    fridgeApi.list().then(data => {
      const next = data.categories || []
      setCategories(next)
      setItems(data.items || [])
    }).catch(() => setError('小冰箱暂时没有打开'))
  }, [])

  const active = useMemo(() => items.filter(item => !item.consumed), [items])

  const createCategory = async () => {
    if (!categoryDraft.trim() || busy) return
    setBusy(true); setError('')
    try {
      const result = await fridgeApi.addCategory(categoryDraft.trim())
      if (result.category) setCategories(current => [...current, result.category])
      setCategoryDraft(''); setCreating(false)
    } catch (reason: any) { setError(reason?.message || '分区没有建成') }
    finally { setBusy(false) }
  }

  const renameCategory = async () => {
    const currentCategory = categories.find(category => category.id === editingId)
    if (!currentCategory || !categoryDraft.trim() || busy) return
    setBusy(true); setError('')
    try {
      const result = await fridgeApi.renameCategory(currentCategory.id, categoryDraft.trim())
      if (result.category) setCategories(current => current.map(category => category.id === result.category.id ? result.category : category))
      setCategoryDraft(''); setEditingId('')
    } catch (reason: any) { setError(reason?.message || '分区没有改好') }
    finally { setBusy(false) }
  }

  const deleteCategory = async () => {
    const currentCategory = categories.find(category => category.id === editingId)
    const currentItems = items.filter(item => item.category === editingId)
    if (!currentCategory || currentItems.length || busy) return
    setBusy(true); setError('')
    try {
      await fridgeApi.deleteCategory(currentCategory.id)
      setCategories(current => current.filter(category => category.id !== currentCategory.id))
      setCategoryDraft(''); setEditingId('')
    } catch (reason: any) { setError(reason?.message || '分区没有删掉') }
    finally { setBusy(false) }
  }

  const add = async (categoryId: string) => {
    const name = itemDrafts[categoryId] || ''
    if (!name.trim() || busy) return
    setBusy(true); setError('')
    try {
      const result = await fridgeApi.add(name.trim(), categoryId)
      if (result.item) setItems(current => [...current, result.item])
      setItemDrafts(current => ({ ...current, [categoryId]: '' }))
    } catch (reason: any) { setError(reason?.message || '食材没有放进去') }
    finally { setBusy(false) }
  }

  const toggle = async (id: string) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const result = await fridgeApi.toggle(id)
      if (result.item) setItems(current => current.map(item => item.id === id ? result.item : item))
    } catch (reason: any) { setError(reason?.message || '状态没有改好') }
    finally { setBusy(false) }
  }

  const share = () => {
    const body = categories.map(category => {
      const names = active.filter(item => item.category === category.id).map(item => item.name)
      return names.length ? `${category.name}：${names.join('、')}` : ''
    }).filter(Boolean).join('\n') || '冰箱现在空空的'
    shareToChat({
      kind: 'fridge', title: '小冰箱', subtitle: `现有 ${active.length} 样食材`, body,
      metadata: { items: active.map(item => ({ name: item.name, category: item.category })) },
    })
    onShared?.()
  }

  const clearConsumed = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      await fridgeApi.clearConsumed()
      setItems(current => current.filter(item => !item.consumed))
    } catch (reason: any) { setError(reason?.message || '没有清理成功') }
    finally { setBusy(false) }
  }

  return <div className="chat-theme pointer-events-none flex h-full w-full items-center justify-center p-3 sm:p-5">
    <motion.section initial={{ opacity: 0, y: 16, scale: .985 }} animate={{ opacity: 1, y: 0, scale: 1 }} className="chat-theme-surface chat-theme-border chat-theme-text pointer-events-auto flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-[28px] border shadow-2xl">
      <header className="chat-room-header flex items-center gap-3 px-5 py-4">
        <span className="chat-theme-accent-soft chat-theme-accent grid h-10 w-10 place-items-center rounded-2xl"><Refrigerator size={19} strokeWidth={1.6}/></span>
        <div className="min-w-0 flex-1"><h2 className="chat-session-title text-lg font-bold">小冰箱</h2><p className="chat-theme-muted mt-0.5 text-[10px]">家里现在有什么</p></div>
        <button type="button" onClick={share} aria-label="把小冰箱分享给星星" title="分享当前库存" className="chat-theme-icon rounded-full p-2 opacity-65"><Share2 size={17}/></button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5">
        <div className="flex items-center justify-between py-3">
          <p className="chat-theme-muted text-[10px]">所有分区</p>
          <button type="button" onClick={() => { setCreating(true); setEditingId(''); setCategoryDraft('') }} aria-label="新建冰箱分区" className="chat-theme-icon flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[10px] opacity-65"><Plus size={13}/>新建分区</button>
        </div>

        {creating && <div className="chat-theme-panel chat-theme-border mb-3 flex items-center gap-2 rounded-2xl border p-2">
          <input autoFocus value={categoryDraft} maxLength={24} onChange={event => setCategoryDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !(event.nativeEvent as any).isComposing) void createCategory() }} placeholder="给新分区起个名字" className="chat-theme-placeholder min-w-0 flex-1 bg-transparent px-2 py-1.5 text-sm outline-none"/>
          <button type="button" onClick={() => { setCreating(false); setCategoryDraft('') }} aria-label="取消新建分区" className="chat-theme-icon rounded-full p-1.5 opacity-45"><X size={14}/></button>
          <button type="button" disabled={!categoryDraft.trim() || busy} onClick={() => void createCategory()} className="chat-theme-accent-bg rounded-full px-3 py-1.5 text-xs disabled:opacity-30">建好</button>
        </div>}

        {!categories.length && !creating ? <div className="flex min-h-64 flex-col items-center justify-center px-6 text-center">
          <span className="chat-theme-soft chat-theme-accent grid h-14 w-14 place-items-center rounded-[22px]"><Refrigerator size={23} strokeWidth={1.3}/></span>
          <h3 className="mt-4 font-serif text-lg">先留一格给喜欢的东西</h3>
          <p className="chat-theme-muted mt-2 text-xs leading-5">这里不会替你预设分类，想怎么分都由你。</p>
          <button type="button" onClick={() => setCreating(true)} className="chat-theme-accent-bg mt-5 rounded-full px-4 py-2 text-xs">新建第一个分区</button>
        </div> : <div className="space-y-4">
          {categories.map(category => {
            const categoryItems = items.filter(item => item.category === category.id)
            const categoryActive = categoryItems.filter(item => !item.consumed).length
            const itemDraft = itemDrafts[category.id] || ''
            const editing = editingId === category.id
            return <section key={category.id} className="chat-theme-soft rounded-[22px] p-3">
              <div className="mb-3 flex items-center gap-2 px-1">
                <div className="min-w-0 flex-1"><h3 className="truncate font-serif text-lg">{category.name}</h3><p className="chat-theme-muted mt-0.5 text-[9px]">现有 {categoryActive} · 吃完 {categoryItems.length - categoryActive}</p></div>
                <button type="button" onClick={() => { setCreating(false); setEditingId(editing ? '' : category.id); setCategoryDraft(editing ? '' : category.name) }} aria-label={`设置分区 ${category.name}`} className="chat-theme-icon rounded-full p-2 opacity-45"><MoreHorizontal size={16}/></button>
              </div>

              {editing && <div className="chat-theme-panel chat-theme-border mb-3 rounded-2xl border p-3">
                <div className="flex items-center gap-2"><Pencil size={13} className="chat-theme-accent"/><input value={categoryDraft} maxLength={24} onChange={event => setCategoryDraft(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !(event.nativeEvent as any).isComposing) void renameCategory() }} className="chat-theme-input min-w-0 flex-1 rounded-xl border px-3 py-2 text-sm outline-none"/><button type="button" disabled={!categoryDraft.trim() || busy} onClick={() => void renameCategory()} className="chat-theme-accent-bg rounded-full px-3 py-2 text-xs disabled:opacity-30">保存</button></div>
                <div className="mt-2 flex items-center justify-between"><span className="text-[9px] opacity-35">{categoryItems.length ? '清空这个分区后才能删除' : '这个分区现在是空的'}</span><button type="button" disabled={!!categoryItems.length || busy} onClick={() => void deleteCategory()} className="flex items-center gap-1 rounded-full px-2 py-1.5 text-[10px] text-red-500/70 disabled:opacity-25"><Trash2 size={12}/>删除分区</button></div>
              </div>}

              <div className="space-y-2">
                {categoryItems.map(item => <button key={item.id} type="button" disabled={busy} onClick={() => void toggle(item.id)} aria-label={`${item.consumed ? '恢复' : '吃掉'} ${item.name}`} className="chat-theme-panel chat-theme-border flex w-full items-center gap-3 rounded-2xl border px-3 py-3 text-left text-sm transition active:scale-[.99] disabled:opacity-45">
                  <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border ${item.consumed ? 'chat-theme-accent-soft chat-theme-accent chat-theme-border' : 'border-current/15'}`}>{item.consumed && <Check size={12}/>}</span>
                  <span className={`min-w-0 flex-1 truncate ${item.consumed ? 'line-through opacity-35' : ''}`}>{item.name}</span>
                </button>)}
                {!categoryItems.length && <div className="chat-theme-panel rounded-2xl px-4 py-5 text-center text-xs opacity-35">这一格还是空的</div>}
              </div>

              <div className="chat-theme-input mt-3 flex items-center rounded-2xl border px-2">
                <input aria-label={`放进 ${category.name}`} value={itemDraft} maxLength={60} onChange={event => setItemDrafts(current => ({ ...current, [category.id]: event.target.value }))} onKeyDown={event => { if (event.key === 'Enter' && !(event.nativeEvent as any).isComposing) void add(category.id) }} placeholder={`放进“${category.name}”…`} className="chat-theme-placeholder min-w-0 flex-1 bg-transparent px-2 py-3 text-sm outline-none"/>
                <button type="button" disabled={busy || !itemDraft.trim()} onClick={() => void add(category.id)} aria-label={`放进 ${category.name}`} className="chat-theme-accent grid h-9 w-9 place-items-center rounded-full disabled:opacity-25"><Plus size={16}/></button>
              </div>
            </section>
          })}
        </div>}

        {error && <p role="alert" className="mt-3 text-center text-[10px] text-red-500/75">{error}</p>}
      </div>

      <footer className="chat-theme-border flex items-center border-t px-5 py-3 text-[10px]">
        <span className="chat-theme-muted flex-1">库存 {active.length} · 已吃完 {items.length - active.length}</span>
        {items.length > active.length && <button type="button" disabled={busy} onClick={() => void clearConsumed()} className="chat-theme-accent rounded-full px-2 py-1 disabled:opacity-30">清掉已吃完</button>}
      </footer>
    </motion.section>
  </div>
}
