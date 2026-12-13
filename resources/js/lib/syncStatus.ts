import { useSyncExternalStore } from 'react'
import { apiFetch, emitTopic, isRealtimeConnected } from './api'
import type { Id } from './types'
import { registerUnsavedWorkCounter } from './unsavedChanges'
import { getEditKey } from '../utils/guestKey'

export type SyncErrorKind = 'auth' | 'network' | 'unknown'

export interface SyncStatus {
  status: 'ok' | 'error'
  kind: SyncErrorKind
  pendingStrokeCount: number
  retrying: boolean
  droppedForAccessCount: number
}

export interface AddStrokeArgs {
  sessionId: Id<'paintingSessions'>
  layerId?: Id<'paintLayers'> | Id<'uploadedImages'> | Id<'aiGeneratedImages'>
  userId?: Id<'users'>
  userColor: string
  points: Array<{ x: number; y: number; pressure?: number }>
  brushColor: string
  brushSize: number
  opacity: number
  isEraser?: boolean
  colorMode?: 'solid' | 'rainbow'
  guestKey?: string
  editKey?: string
}

type StrokeId = Id<'strokes'>
type StoredStrokeArgs = Omit<AddStrokeArgs, 'editKey'>

interface PendingStroke {
  args: StoredStrokeArgs
  usesEditLink: boolean
  resolve?: (id: StrokeId | undefined) => void
}

const MAX_PENDING_STROKES = 100
const MAX_POISON_RETRIES = 3
const STORAGE_KEY = 'wepaintai:pendingStrokes:v1'
const STORAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000

let pendingStrokes: PendingStroke[] = []
let state: SyncStatus = {
  status: 'ok',
  kind: 'unknown',
  pendingStrokeCount: 0,
  retrying: false,
  droppedForAccessCount: 0,
}
let headFailureCount = 0

const listeners = new Set<() => void>()

registerUnsavedWorkCounter(() => pendingStrokes.length)

function setState(partial: Partial<SyncStatus>) {
  state = { ...state, ...partial, pendingStrokeCount: pendingStrokes.length }
  listeners.forEach((l) => l())
}

function persistQueue() {
  if (typeof window === 'undefined') return
  try {
    if (pendingStrokes.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY)
    } else {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          savedAt: Date.now(),
          kind: state.kind,
          strokes: pendingStrokes.map((p) => ({ args: p.args, usesEditLink: p.usesEditLink })),
        }),
      )
    }
  } catch {
    // Quota exceeded / private mode
  }
}

function toPendingStroke(args: AddStrokeArgs): Omit<PendingStroke, 'resolve'> {
  const { editKey, ...rest } = args
  return { args: rest, usesEditLink: !!editKey }
}

function rehydrateEntry(raw: unknown): PendingStroke | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as { args?: unknown; usesEditLink?: unknown }
  if (record.args && typeof record.args === 'object') {
    const pending = toPendingStroke(record.args as AddStrokeArgs)
    return { ...pending, usesEditLink: pending.usesEditLink || record.usesEditLink === true }
  }
  return toPendingStroke(raw as AddStrokeArgs)
}

function rehydrateQueue() {
  if (typeof window === 'undefined') return
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as {
      savedAt?: number
      kind?: SyncErrorKind
      strokes?: unknown[]
    }
    if (
      !Array.isArray(parsed.strokes) ||
      parsed.strokes.length === 0 ||
      (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > STORAGE_MAX_AGE_MS)
    ) {
      window.localStorage.removeItem(STORAGE_KEY)
      return
    }
    pendingStrokes = parsed.strokes
      .slice(-MAX_PENDING_STROKES)
      .map(rehydrateEntry)
      .filter((entry): entry is PendingStroke => entry !== null)
    persistQueue()
    const kind = parsed.kind === 'auth' || parsed.kind === 'network' ? parsed.kind : 'unknown'
    setTimeout(() => {
      if (pendingStrokes.length > 0 && state.status === 'ok') {
        setState({ status: 'error', kind })
        if (typeof navigator === 'undefined' || navigator.onLine) {
          void retrySync()
        }
      }
    }, 0)
  } catch {
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
}
rehydrateQueue()

export function classifySyncError(error: unknown): SyncErrorKind {
  const status = (error as { status?: number } | null)?.status
  if (status === 401 || status === 403 || status === 419) {
    return 'auth'
  }
  if (status !== undefined && (status >= 500 || status === 408 || status === 429)) {
    return 'network'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (
    /unauthorized|unauthenticated|not authenticated|csrf token|session token|auth token|invalid token|expired token|jwt|401|403|419/i.test(
      message,
    )
  ) {
    return 'auth'
  }
  if (
    !isRealtimeConnected() ||
    /network|failed to fetch|load failed|offline|timeout/i.test(message)
  ) {
    return 'network'
  }
  return 'unknown'
}

function isNonRetryableError(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status
  if (status === 400 || status === 422) return true
  const message = error instanceof Error ? error.message : String(error)
  return /ArgumentValidationError|Validation failed/i.test(message)
}

export function hasPendingStrokes(): boolean {
  return pendingStrokes.length > 0
}

export function enqueueStroke(args: AddStrokeArgs): Promise<StrokeId | undefined> {
  return new Promise((resolve) => {
    pendingStrokes.push({ ...toPendingStroke(args), resolve })
    if (pendingStrokes.length > MAX_PENDING_STROKES) {
      const dropped = pendingStrokes.splice(0, pendingStrokes.length - MAX_PENDING_STROKES)
      headFailureCount = 0
      dropped.forEach((d) => d.resolve?.(undefined))
    }
    persistQueue()
    setState({})
  })
}

export function reportSyncFailure(
  error: unknown,
  failedStroke?: AddStrokeArgs,
): Promise<StrokeId | undefined> | undefined {
  const kind = classifySyncError(error)
  const nextKind = state.status === 'error' && state.kind === 'auth' ? 'auth' : kind
  setState({ status: 'error', kind: nextKind })
  return failedStroke ? enqueueStroke(failedStroke) : undefined
}

export function reportSyncSuccess(source: 'stroke' | 'presence' = 'stroke') {
  if (state.status === 'ok' && pendingStrokes.length === 0) return
  if (source === 'presence' && state.status === 'error' && state.kind === 'auth') return
  if (pendingStrokes.length > 0) {
    void retrySync()
  } else {
    setState({ status: 'ok' })
  }
}

export async function retrySync(): Promise<boolean> {
  if (state.retrying) return false
  setState({ retrying: true })
  let replayedAny = false
  let droppedForAccess = false
  try {
    while (pendingStrokes.length > 0) {
      const entry = pendingStrokes[0]
      const removeEntry = () => {
        const idx = pendingStrokes.indexOf(entry)
        if (idx !== -1) pendingStrokes.splice(idx, 1)
        headFailureCount = 0
        persistQueue()
      }
      let replayArgs: AddStrokeArgs = entry.args
      if (entry.usesEditLink) {
        const editKey = getEditKey(entry.args.sessionId)
        if (!editKey) {
          removeEntry()
          entry.resolve?.(undefined)
          droppedForAccess = true
          state = { ...state, droppedForAccessCount: state.droppedForAccessCount + 1 }
          setState({})
          continue
        }
        replayArgs = { ...entry.args, editKey }
      }
      try {
        const { sessionId, guestKey, editKey, ...body } = replayArgs
        const res = await apiFetch<{ strokeId: StrokeId }>(
          `/app/sessions/${sessionId}/strokes`,
          {
            method: 'POST',
            body: { ...body, guestKey, editKey },
            guestKey,
            editKey,
          },
        )
        removeEntry()
        replayedAny = true
        emitTopic(sessionId, 'strokes')
        entry.resolve?.(res.strokeId)
        setState({})
      } catch (error) {
        const kind = classifySyncError(error)
        const poison =
          isNonRetryableError(error) ||
          (kind === 'unknown' && ++headFailureCount >= MAX_POISON_RETRIES)
        if (poison) {
          console.error('[syncStatus] Dropping unreplayable stroke:', error)
          removeEntry()
          entry.resolve?.(undefined)
          setState({})
          continue
        }
        setState({
          status: 'error',
          kind: state.status === 'error' && state.kind === 'auth' ? 'auth' : kind,
        })
        persistQueue()
        return false
      }
    }
    if (state.status === 'error' && !replayedAny && !droppedForAccess) {
      const res = await apiFetch<{ user: unknown | null }>('/app/auth/me')
      if (state.kind === 'auth' && res.user === null) {
        return false
      }
    }
    setState({ status: 'ok' })
    return true
  } catch (error) {
    setState({ status: 'error', kind: classifySyncError(error) })
    return false
  } finally {
    setState({ retrying: false })
  }
}

export function dropEditLinkStrokes(sessionId: string): number {
  const kept: PendingStroke[] = []
  let dropped = 0
  for (const entry of pendingStrokes) {
    if (entry.usesEditLink && entry.args.sessionId === sessionId) {
      entry.resolve?.(undefined)
      dropped += 1
    } else {
      kept.push(entry)
    }
  }
  pendingStrokes = kept
  headFailureCount = 0
  if (dropped > 0) {
    persistQueue()
    state = { ...state, droppedForAccessCount: state.droppedForAccessCount + dropped }
  }
  setState(pendingStrokes.length === 0 ? { status: 'ok', kind: 'unknown' } : {})
  return dropped
}

export function dismissDroppedNotice() {
  if (state.droppedForAccessCount === 0) return
  setState({ droppedForAccessCount: 0 })
}

export function discardAllPendingChanges() {
  discardPendingStrokes()
  setState({ status: 'ok', kind: 'unknown' })
}

export function discardPendingStrokes(sessionId?: string) {
  const kept: PendingStroke[] = []
  for (const entry of pendingStrokes) {
    if (sessionId && entry.args.sessionId !== sessionId) {
      kept.push(entry)
    } else {
      entry.resolve?.(undefined)
    }
  }
  pendingStrokes = kept
  headFailureCount = 0
  persistQueue()
  setState({})
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): SyncStatus {
  return state
}

export function getSyncStatus(): SyncStatus {
  return state
}

const SERVER_SNAPSHOT: SyncStatus = {
  status: 'ok',
  kind: 'unknown',
  pendingStrokeCount: 0,
  retrying: false,
  droppedForAccessCount: 0,
}

function getServerSnapshot(): SyncStatus {
  return SERVER_SNAPSHOT
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
