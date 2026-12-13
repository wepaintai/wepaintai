import { useSyncExternalStore } from 'react'
import { apiFetch } from './api'
import type { Id } from './types'

export type SelfPresence = { presenceId: string; leaveToken: string }
const selfPresence = new Map<string, SelfPresence>()
const listeners = new Set<() => void>()

export function setSelfPresence(sessionId: string, value: SelfPresence | null) {
  const current = selfPresence.get(sessionId)
  if (value === null) {
    if (!current) return
    selfPresence.delete(sessionId)
  } else {
    if (
      current &&
      current.presenceId === value.presenceId &&
      current.leaveToken === value.leaveToken
    ) {
      return
    }
    selfPresence.set(sessionId, value)
  }
  listeners.forEach((listener) => listener())
}

export function getSelfPresence(sessionId: string | null | undefined): SelfPresence | null {
  return sessionId ? selfPresence.get(sessionId) ?? null : null
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useSelfPresenceId(sessionId: string | null | undefined): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => getSelfPresence(sessionId)?.presenceId,
    () => undefined,
  )
}

export interface UpdatePresenceArgs {
  sessionId: Id<'paintingSessions'>
  guestId?: string
  userColor: string
  userName: string
  cursorX: number
  cursorY: number
  isDrawing: boolean
  currentTool: string
  guestKey?: string
  editKey?: string
}

export async function postPresenceUpdate(
  args: UpdatePresenceArgs,
): Promise<SelfPresence | null> {
  const { sessionId, guestKey, editKey, ...body } = args
  return await apiFetch<SelfPresence | null>(`/app/sessions/${sessionId}/presence`, {
    method: 'POST',
    body: { ...body, guestKey, editKey },
    guestKey,
    editKey,
  })
}
