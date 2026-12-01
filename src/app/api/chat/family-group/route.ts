import { NextRequest, NextResponse } from 'next/server'
import { familyGroupRunStatus, startFamilyGroupTurn } from '@/server/family-group'
import { familyGroup } from '@/server/family-group-context'

export const runtime = 'nodejs'
export const maxDuration = 30

const SAFE_ID = /^[A-Za-z0-9._:-]{1,180}$/

function valid(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value)
}

export async function GET(request: NextRequest) {
  const sessionId = request.nextUrl.searchParams.get('session_id')
  const turnId = request.nextUrl.searchParams.get('turn_id')
  if (!valid(sessionId) || !valid(turnId)) return NextResponse.json({ error: 'invalid_id' }, { status: 400 })
  return NextResponse.json(familyGroupRunStatus(sessionId, turnId) || { status: 'missing', phase: 'completed' })
}

export async function POST(request: NextRequest) {
  const body = await request.json()
  if (!valid(body?.session_id) || !valid(body?.turn_id)) return NextResponse.json({ error: 'invalid_id' }, { status: 400 })
  const target = ['everyone', 'star', 'baby'].includes(body.target) ? body.target : 'everyone'
  const group = familyGroup(body.session_id)
  if (!group || !group.messages?.some((message: any) => message.id === body.turn_id && message.speaker === 'fire')) {
    return NextResponse.json({ error: 'group_turn_not_found' }, { status: 404 })
  }
  return NextResponse.json(startFamilyGroupTurn(group.id, body.turn_id, target), { status: 202 })
}
