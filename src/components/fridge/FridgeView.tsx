'use client'

import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Check, Plus, Share2 } from 'lucide-react'
import { fridge as fridgeApi } from '@/lib/api'
import { FRIDGE_CATEGORIES, type FridgeCategory } from '@/lib/fridge'
import { shareToChat } from '@/lib/share'
import { useTheme } from '@/lib/theme'

interface FridgeItem {
  id: string
  name: string
  category: FridgeCategory
  consumed: boolean
  created_at: string
  updated_at: string
}

export function FridgeView({ onShared }: { onShared?: () => void }) {
  const night = useTheme(state => state.theme === 'night')
  const [items, setItems] = useState<FridgeItem[]>([])
  const [name, setName] = useState('')
  const [category, setCategory] = useState<FridgeCategory>('fruit')
  const [busy, setBusy] = useState(false)

  useEffect(() => { fridgeApi.list().then(data => setItems(data.items || [])).catch(() => {}) }, [])
  const active = useMemo(() => items.filter(item => !item.consumed), [items])

  const add = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    try {
      const result = await fridgeApi.add(name.trim(), category)
      if (result.item) setItems(current => [...current, result.item])
      setName('')
    } finally { setBusy(false) }
  }

  const toggle = async (id: string) => {
    if (busy) return
    setBusy(true)
    try {
      const result = await fridgeApi.toggle(id)
      if (result.item) setItems(current => current.map(item => item.id === id ? result.item : item))
    } finally { setBusy(false) }
  }

  const share = () => {
    const body = FRIDGE_CATEGORIES.map(group => {
      const names = active.filter(item => item.category === group.id).map(item => item.name)
      return names.length ? `${group.label}：${names.join('、')}` : ''
    }).filter(Boolean).join('\n') || '冰箱现在空空的'
    shareToChat({
      kind: 'fridge', title: '小冰箱', subtitle: `现有 ${active.length} 样食材`, body,
      metadata: { items: active.map(item => ({ name: item.name, category: item.category })) },
    })
    onShared?.()
  }

  const clearConsumed = async () => {
    if (busy) return
    setBusy(true)
    try {
      await fridgeApi.clearConsumed()
      setItems(current => current.filter(item => !item.consumed))
    } finally { setBusy(false) }
  }

  return <div className="receipt-stage pointer-events-none flex h-full w-full items-center justify-center p-3 sm:p-4">
    <motion.div initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} className={`receipt-ticket pointer-events-auto relative max-h-[92dvh] w-full max-w-sm overflow-y-auto p-5 font-receipt sm:p-6 ${night ? 'receipt-ticket-night todo-receipt-night' : ''}`}>
      <header className="relative text-center">
        <button type="button" onClick={share} aria-label="把小冰箱分享给星星" title="分享当前库存" className="absolute left-0 top-0 text-receipt-ink/35 hover:text-receipt-ink/70"><Share2 size={15}/></button>
        <h2 className="text-[21px] font-bold tracking-[.08em] text-receipt-ink">Little Fridge</h2>
        <p className="receipt-ticket-accent mt-1 text-[10px] font-bold tracking-[.16em]">家里现在有什么</p>
      </header>

      <div className="receipt-ticket-rule my-4"/>
      <div className="space-y-5">
        {FRIDGE_CATEGORIES.map(group => {
          const groupItems = items.filter(item => item.category === group.id)
          return <section key={group.id}>
            <div className="mb-2 flex items-center justify-between border-b border-dashed border-receipt-line pb-1 text-[10px] font-bold tracking-[.16em] text-receipt-ink/55"><span>{group.label}</span><span>{groupItems.filter(item => !item.consumed).length}</span></div>
            <div className="space-y-1.5">
              {groupItems.map(item => <button key={item.id} type="button" disabled={busy} onClick={() => void toggle(item.id)} aria-label={`${item.consumed ? '恢复' : '吃掉'} ${item.name}`} className="flex w-full items-center gap-2 text-left text-sm text-receipt-ink disabled:opacity-45">
                <span className={`grid h-5 w-5 shrink-0 place-items-center rounded border ${item.consumed ? 'border-receipt-stamp text-receipt-stamp' : 'border-receipt-ink/30'}`}>{item.consumed && <Check size={12}/>}</span>
                <span className={item.consumed ? 'line-through opacity-35' : ''}>{item.name}</span>
              </button>)}
              {!groupItems.length && <p className="text-[10px] text-receipt-ink/20">—</p>}
            </div>
          </section>
        })}
      </div>

      <div className="receipt-ticket-rule my-4"/>
      <div className="flex items-end gap-2">
        <select aria-label="食材分类" value={category} onChange={event => setCategory(event.target.value as FridgeCategory)} className="w-[5.5rem] border-b border-dashed border-receipt-line bg-transparent py-2 text-xs text-receipt-ink outline-none">
          {FRIDGE_CATEGORIES.map(group => <option key={group.id} value={group.id}>{group.label}</option>)}
        </select>
        <input aria-label="新食材" value={name} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !(event.nativeEvent as any).isComposing) void add() }} placeholder="放点什么进去…" className="min-w-0 flex-1 border-b border-dashed border-receipt-line bg-transparent py-2 text-sm text-receipt-ink outline-none placeholder:text-receipt-ink/25"/>
        <button type="button" disabled={busy || !name.trim()} onClick={() => void add()} aria-label="放进冰箱" className="pb-2 text-receipt-stamp disabled:opacity-25"><Plus size={16}/></button>
      </div>

      <div className="receipt-ticket-rule my-4"/>
      <footer className="text-center text-[10px] text-receipt-ink/35">
        <p>库存 {active.length} · 已吃掉 {items.length - active.length}</p>
        {items.length > active.length && <button type="button" disabled={busy} onClick={() => void clearConsumed()} className="mt-2 border-b border-dashed border-receipt-line pb-0.5 text-receipt-stamp disabled:opacity-30">清掉已吃完</button>}
        <div className="mt-3 flex justify-center gap-px">{Array.from({ length: 30 }, (_, index) => <span key={index} className="bg-receipt-ink/20" style={{ width: index % 3 === 0 ? 2 : 1, height: 18 }}/>)}</div>
      </footer>
    </motion.div>
  </div>
}
