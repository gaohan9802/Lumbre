import { NextRequest, NextResponse } from 'next/server'
import { addFridgeItem, clearConsumedFridgeItems, listFridgeItems, toggleFridgeItem } from '@/server/data/repositories/fridge'

export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json({ items: listFridgeItems() })
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    if (body.action === 'add') return NextResponse.json({ item: addFridgeItem(body.name, body.category) })
    if (body.action === 'toggle') return NextResponse.json({ item: toggleFridgeItem(body.id) })
    if (body.action === 'clear_consumed') return NextResponse.json({ removed: clearConsumedFridgeItems() })
    return NextResponse.json({ error: 'unknown_action' }, { status: 400 })
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'fridge_error' }, { status: 400 })
  }
}
