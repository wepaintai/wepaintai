import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  apiFetch,
  emitTopic,
  subscribeSessionRealtime,
  useApiQuery,
} from '../lib/api'
import { useAuthState } from '../lib/auth'
import type { Id, SanitizedSession } from '../lib/types'
import { p2pLogger } from '../lib/p2p-logger'
import { createStableStrokeReuser } from '../utils/stableStrokes'
import {
  holdCapabilitiesWhileLoading,
  resolveSessionCapabilities,
} from '../utils/sessionCapabilities'
import {
  dropEditLinkStrokes,
  enqueueStroke,
  hasPendingStrokes,
  reportSyncFailure,
  reportSyncSuccess,
  retrySync,
} from '../lib/syncStatus'
import { beginInFlightStroke, endInFlightStroke } from '../lib/unsavedChanges'
import {
  getSelfPresence,
  postPresenceUpdate,
  setSelfPresence,
  useSelfPresenceId,
} from '../lib/presenceClient'
import {
  clearCurrentGuestSession,
  generateGuestKey,
  getClientId,
  getCurrentGuestSession,
  getEditKey,
  getGuestKey,
  removeEditKey,
  removeGuestKey,
  setGuestKey,
  subscribeEditKeys,
} from '../utils/guestKey'

export interface PaintPoint {
  x: number
  y: number
  pressure?: number
}

export interface Stroke {
  _id: Id<'strokes'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  layerId?: Id<'paintLayers'> | Id<'uploadedImages'> | Id<'aiGeneratedImages'>
  userId?: Id<'users'>
  userColor: string
  points: PaintPoint[]
  brushColor: string
  brushSize: number
  opacity: number
  strokeOrder: number
  isEraser?: boolean
  colorMode?: 'solid' | 'rainbow'
}

export interface UserPresence {
  _id: Id<'userPresence'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  userId?: Id<'users'>
  userColor: string
  userName: string
  cursorX: number
  cursorY: number
  isDrawing: boolean
  currentTool: string
  lastSeen: number
}

export interface LiveStroke {
  _id: Id<'liveStrokes'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  userId?: Id<'users'>
  userColor: string
  userName: string
  points: PaintPoint[]
  brushColor: string
  brushSize: number
  opacity: number
  colorMode?: 'solid' | 'rainbow'
  lastUpdated: number
}

export interface CurrentUser {
  id: Id<'users'> | null
  name: string
  color: string
}

export interface UndoRedoAvailability {
  canUndo: boolean
  canRedo: boolean
  strokeCount: number
  deletedCount: number
  lastStrokeId?: string
  cacheWarmed: boolean
}

export interface UsePaintingSessionOptions {
  includeLiveStrokes?: boolean
}

type SessionResponse =
  | { status: 'ok'; session: SanitizedSession; canEdit: boolean; isOwner: boolean }
  | { status: 'not_found' }
  | { status: 'unauthorized' }

const EMPTY_STROKES: Stroke[] = []
const EMPTY_PRESENCE: UserPresence[] = []
const EMPTY_LIVE_STROKES: LiveStroke[] = []

const PENDING_GUEST_IDENTITY: CurrentUser = {
  id: null,
  name: 'Anonymous User',
  color: 'hsl(0, 0%, 60%)',
}

function hashIdentitySeed(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = (hash + seed.charCodeAt(i)) % 360000
  }
  return hash
}

function getUserColor(seed: string): string {
  return `hsl(${hashIdentitySeed(seed) % 360}, 70%, 50%)`
}

function createGuestIdentity(clientId: string): CurrentUser {
  const hash = hashIdentitySeed(clientId)
  return {
    id: null,
    name: `Guest ${hash % 1000}`,
    color: `hsl(${hash % 360}, 70%, 50%)`,
  }
}

const noopSubscribe = () => () => {}
const getServerClientId = () => null

export function usePaintingSession(
  sessionId: Id<'paintingSessions'> | null,
  options?: UsePaintingSessionOptions,
) {
  const includeLiveStrokes = options?.includeLiveStrokes ?? true
  const { user: authenticatedUser } = useAuthState()
  const guestClientId = useSyncExternalStore(noopSubscribe, getClientId, getServerClientId)

  const authenticatedUserId = authenticatedUser?._id
  const authenticatedUserName = authenticatedUser?.name
  const authenticatedUserEmail = authenticatedUser?.email

  const currentUser = useMemo<CurrentUser>(() => {
    if (authenticatedUserId) {
      return {
        id: authenticatedUserId,
        name: authenticatedUserName || authenticatedUserEmail || 'User',
        color: getUserColor(authenticatedUserId),
      }
    }
    return guestClientId ? createGuestIdentity(guestClientId) : PENDING_GUEST_IDENTITY
  }, [authenticatedUserId, authenticatedUserName, authenticatedUserEmail, guestClientId])

  const [createdGuestKey, setCreatedGuestKey] = useState<{
    sessionId: Id<'paintingSessions'>
    key: string
  } | null>(null)

  const localGuestKey =
    getGuestKey(sessionId) ||
    (sessionId && createdGuestKey?.sessionId === sessionId ? createdGuestKey.key : null)
  const localEditKey = useSyncExternalStore(
    subscribeEditKeys,
    () => getEditKey(sessionId),
    () => null,
  )

  const { data: sessionResult } = useApiQuery<SessionResponse>(
    sessionId ? `/app/sessions/${encodeURIComponent(sessionId)}` : null,
    {
      scope: sessionId ?? 'global',
      topics: ['session'],
      guestKey: localGuestKey,
      editKey: localEditKey,
    },
  )

  const session = sessionResult?.status === 'ok' ? sessionResult.session : null
  const resolvedCapabilities = resolveSessionCapabilities(sessionResult, {
    currentUserId: authenticatedUser?._id ?? null,
    hasGuestKey: !!localGuestKey,
  })

  const [lastCapabilities, setLastCapabilities] = useState<{
    sessionId: string
    canEdit: boolean
    isOwner: boolean
  } | null>(null)

  const { canEdit, isOwner } = holdCapabilitiesWhileLoading({
    sessionId,
    sessionResult,
    resolved: resolvedCapabilities,
    last: lastCapabilities,
  })

  useEffect(() => {
    if (!sessionId || sessionResult === undefined) return
    setLastCapabilities((prev) =>
      prev &&
      prev.sessionId === sessionId &&
      prev.canEdit === resolvedCapabilities.canEdit &&
      prev.isOwner === resolvedCapabilities.isOwner
        ? prev
        : {
            sessionId,
            canEdit: resolvedCapabilities.canEdit,
            isOwner: resolvedCapabilities.isOwner,
          },
    )
  }, [sessionId, sessionResult, resolvedCapabilities.canEdit, resolvedCapabilities.isOwner])

  const canEditRef = useRef(canEdit)
  canEditRef.current = canEdit

  const sessionStatus: 'loading' | 'ok' | 'not_found' | 'unauthorized' =
    sessionResult === undefined ? 'loading' : sessionResult.status
  const canReadSessionData = sessionStatus === 'ok'

  useEffect(() => {
    if (!sessionId || !canReadSessionData) return
    return subscribeSessionRealtime(sessionId, localGuestKey, localEditKey)
  }, [sessionId, canReadSessionData, localGuestKey, localEditKey])

  const { data: strokes } = useApiQuery<Stroke[]>(
    sessionId && canReadSessionData ? `/app/sessions/${sessionId}/strokes` : null,
    {
      scope: sessionId ?? 'global',
      topics: ['strokes'],
      guestKey: localGuestKey,
      editKey: localEditKey,
    },
  )

  const { data: presence } = useApiQuery<UserPresence[]>(
    sessionId && canReadSessionData ? `/app/sessions/${sessionId}/presence` : null,
    {
      scope: sessionId ?? 'global',
      topics: ['presence'],
      guestKey: localGuestKey,
      editKey: localEditKey,
      pollIntervalMs: 15000,
    },
  )

  const { data: liveStrokes } = useApiQuery<LiveStroke[]>(
    includeLiveStrokes && sessionId && canReadSessionData
      ? `/app/sessions/${sessionId}/live-strokes`
      : null,
    {
      scope: sessionId ?? 'global',
      topics: ['liveStrokes'],
      guestKey: localGuestKey,
      editKey: localEditKey,
    },
  )

  const { data: undoRedoAvailability } = useApiQuery<UndoRedoAvailability>(
    sessionId && canReadSessionData ? `/app/sessions/${sessionId}/strokes/availability` : null,
    {
      scope: sessionId ?? 'global',
      topics: ['strokes'],
      guestKey: localGuestKey,
      editKey: localEditKey,
    },
  )

  const viewerId = currentUser.id || currentUser.name
  const { data: viewerState } = useApiQuery<{ lastAckedStrokeOrder: number } | null>(
    sessionId && viewerId && canReadSessionData
      ? `/app/sessions/${sessionId}/viewer-state?viewerId=${encodeURIComponent(viewerId)}`
      : null,
    {
      scope: sessionId ?? 'global',
      guestKey: localGuestKey,
      editKey: localEditKey,
    },
  )

  const localLastAckedStrokeOrderRef = useRef<number>(0)

  useEffect(() => {
    if (!sessionId || !localEditKey || !sessionResult) return
    if (
      sessionResult.status === 'unauthorized' ||
      (sessionResult.status === 'ok' && sessionResult.canEdit === false)
    ) {
      removeEditKey(sessionId)
      dropEditLinkStrokes(sessionId)
    }
  }, [sessionId, localEditKey, sessionResult])

  const claimingGuestSessionRef = useRef(false)
  useEffect(() => {
    if (!sessionId || !authenticatedUser || !session) return
    if (!session.hasGuestOwner) return
    const guestKey = getGuestKey(sessionId)
    if (!guestKey) return
    if (claimingGuestSessionRef.current) return
    claimingGuestSessionRef.current = true
    apiFetch(`/app/sessions/${sessionId}/claim`, {
      method: 'POST',
      body: { guestKey },
      guestKey,
    })
      .then(() => {
        removeGuestKey(sessionId)
        setCreatedGuestKey((prev) => (prev?.sessionId === sessionId ? null : prev))
        if (getCurrentGuestSession() === sessionId) {
          clearCurrentGuestSession()
        }
        emitTopic(sessionId, 'session')
        emitTopic('global', 'library')
      })
      .catch((e) => {
        console.error('[usePaintingSession] Failed to claim guest session:', e)
      })
      .finally(() => {
        claimingGuestSessionRef.current = false
      })
  }, [sessionId, authenticatedUser, session])

  useEffect(() => {
    localLastAckedStrokeOrderRef.current = 0
  }, [sessionId])

  useEffect(() => {
    if (viewerState?.lastAckedStrokeOrder) {
      localLastAckedStrokeOrderRef.current = viewerState.lastAckedStrokeOrder
    }
  }, [viewerState])

  useEffect(() => {
    if (canEdit && strokes && strokes.length > 0 && sessionId && currentUser.id) {
      const maxStrokeOrder = strokes.reduce((max, s) => Math.max(max, s.strokeOrder), 0)
      if (maxStrokeOrder > localLastAckedStrokeOrderRef.current) {
        localLastAckedStrokeOrderRef.current = maxStrokeOrder
        apiFetch(`/app/sessions/${sessionId}/viewer-state`, {
          method: 'POST',
          body: {
            viewerId: currentUser.id,
            lastAckedStrokeOrder: maxStrokeOrder,
            guestKey: localGuestKey || undefined,
            editKey: localEditKey || undefined,
          },
          guestKey: localGuestKey,
          editKey: localEditKey,
        }).catch((e) => reportSyncFailure(e))
      }
    }
  }, [canEdit, strokes, sessionId, currentUser.id, localGuestKey, localEditKey])

  const createNewSession = useCallback(
    async (name?: string, canvasWidth = 800, canvasHeight = 600) => {
      const payload: {
        name?: string
        canvasWidth: number
        canvasHeight: number
        isPublic: boolean
        guestKey?: string
      } = { name, canvasWidth, canvasHeight, isPublic: false }

      if (!authenticatedUser) {
        const guestKey = generateGuestKey()
        payload.guestKey = guestKey
        const res = await apiFetch<{ sessionId: Id<'paintingSessions'> }>('/app/sessions', {
          method: 'POST',
          body: payload,
        })
        if (res.sessionId) {
          setGuestKey(res.sessionId, guestKey)
          setCreatedGuestKey({ sessionId: res.sessionId, key: guestKey })
        }
        return res.sessionId
      }

      const res = await apiFetch<{ sessionId: Id<'paintingSessions'> }>('/app/sessions', {
        method: 'POST',
        body: payload,
      })
      emitTopic('global', 'library')
      return res.sessionId
    },
    [authenticatedUser],
  )

  const addStrokeToSession = useCallback(
    async (
      points: PaintPoint[],
      brushColor: string,
      brushSize: number,
      opacity = 1,
      isEraser = false,
      layerId?: string | null,
      colorMode?: 'solid' | 'rainbow',
    ) => {
      if (!sessionId || !canEdit) return

      const strokeArgs = {
        sessionId,
        layerId: layerId
          ? (layerId as Id<'paintLayers'> | Id<'uploadedImages'> | Id<'aiGeneratedImages'>)
          : undefined,
        userId: currentUser.id || undefined,
        userColor: currentUser.color,
        points,
        brushColor,
        brushSize,
        opacity,
        isEraser,
        colorMode,
        guestKey: localGuestKey || undefined,
        editKey: localEditKey || undefined,
      }

      if (hasPendingStrokes()) {
        const replayPromise = enqueueStroke(strokeArgs)
        void retrySync()
        return replayPromise
      }

      beginInFlightStroke()
      try {
        const { sessionId: sid, guestKey, editKey, ...body } = strokeArgs
        const res = await apiFetch<{ strokeId: Id<'strokes'> }>(`/app/sessions/${sid}/strokes`, {
          method: 'POST',
          body: { ...body, guestKey, editKey },
          guestKey,
          editKey,
        })
        emitTopic(sid, 'strokes')
        reportSyncSuccess()
        return res.strokeId
      } catch (e) {
        console.error('[usePaintingSession] Failed to save stroke:', e)
        return reportSyncFailure(e, strokeArgs)
      } finally {
        endInFlightStroke()
      }
    },
    [sessionId, canEdit, currentUser, localGuestKey, localEditKey],
  )

  const selfPresenceId = useSelfPresenceId(sessionId)

  const presenceIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const lastPresenceSentAtRef = useRef<number>(0)
  const pendingPresenceRef = useRef<{
    cursorX: number
    cursorY: number
    isDrawing: boolean
    currentTool: string
  } | null>(null)
  const lastSentPresenceRef = useRef<{
    cursorX: number
    cursorY: number
    isDrawing: boolean
    currentTool: string
  } | null>(null)
  const presenceInFlightRef = useRef<boolean>(false)
  const presenceThrottleMsRef = useRef<number>(250)

  const setPresenceCadence = useCallback((mode: 'realtime' | 'coarse') => {
    presenceThrottleMsRef.current = mode === 'realtime' ? 250 : 20000
  }, [])

  useEffect(() => {
    pendingPresenceRef.current = null
    lastSentPresenceRef.current = null
    lastPresenceSentAtRef.current = 0
  }, [sessionId])

  const flushPresence = useCallback(async () => {
    if (!sessionId || !canEdit) return
    if (presenceInFlightRef.current) return
    const payload = pendingPresenceRef.current
    if (!payload) return

    presenceInFlightRef.current = true
    try {
      const result = await postPresenceUpdate({
        sessionId,
        guestId: currentUser.id ? undefined : getClientId(),
        userColor: currentUser.color,
        userName: currentUser.name,
        guestKey: localGuestKey || undefined,
        editKey: localEditKey || undefined,
        ...payload,
      })
      if (result) {
        setSelfPresence(sessionId, result)
      }
      lastPresenceSentAtRef.current = Date.now()
      lastSentPresenceRef.current = payload
      if (pendingPresenceRef.current === payload) {
        pendingPresenceRef.current = null
      }
      reportSyncSuccess('presence')
    } catch (e) {
      reportSyncFailure(e)
    } finally {
      presenceInFlightRef.current = false
    }
  }, [
    sessionId,
    canEdit,
    currentUser.id,
    currentUser.color,
    currentUser.name,
    localGuestKey,
    localEditKey,
  ])

  useEffect(() => {
    if (!sessionId || !canEdit || !canReadSessionData) return
    if (presenceIntervalRef.current) {
      clearInterval(presenceIntervalRef.current)
      presenceIntervalRef.current = null
    }
    // Register initial presence immediately on session entry so collaborators
    // (including guests) show up in PresenceStrip and receive selfPresenceId
    // for P2P before their first pointer move.
    if (!lastSentPresenceRef.current && !pendingPresenceRef.current) {
      pendingPresenceRef.current = {
        cursorX: -1,
        cursorY: -1,
        isDrawing: false,
        currentTool: 'brush',
      }
      void flushPresence()
    }
    presenceIntervalRef.current = setInterval(() => {
      if (!pendingPresenceRef.current && lastSentPresenceRef.current) {
        pendingPresenceRef.current = lastSentPresenceRef.current
      }
      void flushPresence()
    }, 20000)

    return () => {
      if (presenceIntervalRef.current) {
        clearInterval(presenceIntervalRef.current)
        presenceIntervalRef.current = null
      }
    }
  }, [sessionId, canEdit, canReadSessionData, flushPresence])

  const updateUserPresence = useCallback(
    async (cursorX: number, cursorY: number, isDrawing: boolean, currentTool: string) => {
      if (!sessionId || !canEdit) return
      const last = lastSentPresenceRef.current
      if (
        !pendingPresenceRef.current &&
        last &&
        last.cursorX === cursorX &&
        last.cursorY === cursorY &&
        last.isDrawing === isDrawing &&
        last.currentTool === currentTool
      ) {
        return
      }
      pendingPresenceRef.current = { cursorX, cursorY, isDrawing, currentTool }
      if (Date.now() - lastPresenceSentAtRef.current > presenceThrottleMsRef.current) {
        await flushPresence()
      }
    },
    [sessionId, canEdit, flushPresence],
  )

  const clearSession = useCallback(async () => {
    if (!sessionId || !isOwner) return
    try {
      await Promise.all([
        apiFetch(`/app/sessions/${sessionId}/strokes/clear`, {
          method: 'POST',
          body: { guestKey: localGuestKey || undefined },
          guestKey: localGuestKey,
        }),
        apiFetch(`/app/sessions/${sessionId}/live-strokes`, {
          method: 'DELETE',
          guestKey: localGuestKey,
        }),
      ])
      emitTopic(sessionId, 'strokes')
      emitTopic(sessionId, 'liveStrokes')
    } catch (e) {
      reportSyncFailure(e)
      throw e
    }

    localLastAckedStrokeOrderRef.current = 0
    if (currentUser.id) {
      await apiFetch(`/app/sessions/${sessionId}/viewer-state`, {
        method: 'POST',
        body: {
          viewerId: currentUser.id,
          lastAckedStrokeOrder: 0,
          guestKey: localGuestKey || undefined,
          editKey: localEditKey || undefined,
        },
        guestKey: localGuestKey,
        editKey: localEditKey,
      })
    }
  }, [sessionId, isOwner, currentUser.id, localGuestKey, localEditKey])

  const undoLastStroke = useCallback(async () => {
    if (!sessionId || !canEdit) return false
    try {
      const res = await apiFetch<{ undone: boolean }>(`/app/sessions/${sessionId}/strokes/undo`, {
        method: 'POST',
        body: {
          guestKey: localGuestKey || undefined,
          editKey: localEditKey || undefined,
        },
        guestKey: localGuestKey,
        editKey: localEditKey,
      })
      emitTopic(sessionId, 'strokes')
      reportSyncSuccess()
      return res.undone
    } catch (e) {
      console.error('[usePaintingSession] Failed to undo stroke:', e)
      reportSyncFailure(e)
      return false
    }
  }, [sessionId, canEdit, localGuestKey, localEditKey])

  const redoLastStroke = useCallback(async () => {
    if (!sessionId || !canEdit) return false
    try {
      const res = await apiFetch<{ redone: boolean }>(`/app/sessions/${sessionId}/strokes/redo`, {
        method: 'POST',
        body: {
          guestKey: localGuestKey || undefined,
          editKey: localEditKey || undefined,
        },
        guestKey: localGuestKey,
        editKey: localEditKey,
      })
      emitTopic(sessionId, 'strokes')
      reportSyncSuccess()
      return res.redone
    } catch (e) {
      console.error('[usePaintingSession] Failed to redo stroke:', e)
      reportSyncFailure(e)
      return false
    }
  }, [sessionId, canEdit, localGuestKey, localEditKey])

  const liveStrokeUpdateRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingLiveStrokeRef = useRef<{
    points: PaintPoint[]
    brushColor: string
    brushSize: number
    opacity: number
    colorMode?: 'solid' | 'rainbow'
  } | null>(null)
  const lastUpdateTimeRef = useRef<number>(0)

  const sendLiveStroke = useCallback(
    (payload: {
      points: PaintPoint[]
      brushColor: string
      brushSize: number
      opacity: number
      colorMode?: 'solid' | 'rainbow'
    }) => {
      if (!sessionId) return
      apiFetch(`/app/sessions/${sessionId}/live-strokes`, {
        method: 'POST',
        body: {
          userId: currentUser.id || undefined,
          guestId: currentUser.id ? undefined : getClientId(),
          userColor: currentUser.color,
          userName: currentUser.name,
          ...payload,
          guestKey: localGuestKey || undefined,
          editKey: localEditKey || undefined,
        },
        guestKey: localGuestKey,
        editKey: localEditKey,
      }).catch((e) => reportSyncFailure(e))
    },
    [sessionId, currentUser, localGuestKey, localEditKey],
  )

  const updateLiveStrokeForUser = useCallback(
    (
      points: PaintPoint[],
      brushColor: string,
      brushSize: number,
      opacity = 1,
      colorMode?: 'solid' | 'rainbow',
    ) => {
      if (!sessionId || !canEdit) return
      const now = Date.now()
      const timeSinceLastUpdate = now - lastUpdateTimeRef.current
      pendingLiveStrokeRef.current = { points, brushColor, brushSize, opacity, colorMode }

      if (points.length === 1 || timeSinceLastUpdate >= 16) {
        lastUpdateTimeRef.current = now
        p2pLogger.logServer('updateLiveStroke', { pointCount: points.length })
        sendLiveStroke({ points, brushColor, brushSize, opacity, colorMode })
        pendingLiveStrokeRef.current = null
        if (liveStrokeUpdateRef.current) {
          clearTimeout(liveStrokeUpdateRef.current)
          liveStrokeUpdateRef.current = null
        }
        return
      }

      if (liveStrokeUpdateRef.current) {
        clearTimeout(liveStrokeUpdateRef.current)
      }
      liveStrokeUpdateRef.current = setTimeout(() => {
        const pending = pendingLiveStrokeRef.current
        if (pending) {
          lastUpdateTimeRef.current = Date.now()
          p2pLogger.logServer('updateLiveStroke (throttled)', {
            pointCount: pending.points.length,
          })
          sendLiveStroke(pending)
          pendingLiveStrokeRef.current = null
        }
        liveStrokeUpdateRef.current = null
      }, 16)
    },
    [sessionId, canEdit, sendLiveStroke],
  )

  const clearLiveStrokeForUser = useCallback(async () => {
    if (!sessionId || !canEdit) return
    await apiFetch(`/app/sessions/${sessionId}/live-strokes/clear`, {
      method: 'POST',
      body: {
        guestId: currentUser.id ? undefined : getClientId(),
        guestKey: localGuestKey || undefined,
        editKey: localEditKey || undefined,
      },
      guestKey: localGuestKey,
      editKey: localEditKey,
    })
  }, [sessionId, canEdit, currentUser.id, localGuestKey, localEditKey])

  const editorSessionsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (sessionId && canEdit) editorSessionsRef.current.add(sessionId)
  }, [sessionId, canEdit])

  const pendingLeaveRef = useRef<{
    key: string
    timer: ReturnType<typeof setTimeout>
    run: () => void
  } | null>(null)

  useEffect(() => {
    const currentSessionId = sessionId
    const currentViewerId = currentUser.id
    const leaveKey = `${currentSessionId ?? ''}|${currentViewerId ?? 'guest'}`

    if (pendingLeaveRef.current?.key === leaveKey) {
      clearTimeout(pendingLeaveRef.current.timer)
      pendingLeaveRef.current = null
    }

    const handlePageHide = () => {
      if (!currentSessionId || !canEditRef.current) return
      if (typeof navigator.sendBeacon !== 'function') return
      const self = getSelfPresence(currentSessionId)
      if (!self) return
      const payload = JSON.stringify({
        sessionId: currentSessionId,
        presenceId: self.presenceId,
        leaveToken: self.leaveToken,
      })
      navigator.sendBeacon('/api/presence/leave', new Blob([payload], { type: 'text/plain' }))
    }
    window.addEventListener('pagehide', handlePageHide)

    return () => {
      window.removeEventListener('pagehide', handlePageHide)
      if (liveStrokeUpdateRef.current) {
        clearTimeout(liveStrokeUpdateRef.current)
        liveStrokeUpdateRef.current = null
      }
      if (!currentSessionId || !editorSessionsRef.current.has(currentSessionId)) return
      const runLeave = () => {
        pendingLeaveRef.current = null
        const currentGuestKey = getGuestKey(currentSessionId) || undefined
        const currentEditKey = getEditKey(currentSessionId) || undefined
        if (getSelfPresence(currentSessionId)) {
          void apiFetch(`/app/sessions/${currentSessionId}/presence/leave`, {
            method: 'POST',
            body: {
              guestId: currentViewerId ? undefined : getClientId(),
              guestKey: currentGuestKey,
              editKey: currentEditKey,
            },
            guestKey: currentGuestKey,
            editKey: currentEditKey,
          }).catch(() => {})
          setSelfPresence(currentSessionId, null)
        }
        if (currentViewerId) {
          void apiFetch(`/app/sessions/${currentSessionId}/viewer-state/remove`, {
            method: 'POST',
            body: {
              viewerId: currentViewerId,
              guestKey: currentGuestKey,
              editKey: currentEditKey,
            },
            guestKey: currentGuestKey,
            editKey: currentEditKey,
          }).catch(() => {})
        }
      }
      const previous = pendingLeaveRef.current
      if (previous) {
        clearTimeout(previous.timer)
        previous.run()
      }
      pendingLeaveRef.current = { key: leaveKey, timer: setTimeout(runLeave, 0), run: runLeave }
    }
  }, [sessionId, currentUser.id])

  const reuseStrokes = useMemo(() => createStableStrokeReuser<Stroke>(), [])
  const stableStrokes = useMemo(
    () => reuseStrokes(strokes as Stroke[] | undefined),
    [reuseStrokes, strokes],
  )

  const { memoizedStrokes, lastStrokeInfo } = useMemo(() => {
    const list = stableStrokes
    if (!list || list.length === 0) {
      return { memoizedStrokes: EMPTY_STROKES, lastStrokeInfo: null }
    }
    let sorted = list
    let needsSort = false
    for (let i = 1; i < list.length; i++) {
      if (list[i].strokeOrder < list[i - 1].strokeOrder) {
        needsSort = true
        break
      }
    }
    if (needsSort) {
      sorted = [...list].sort((a, b) => a.strokeOrder - b.strokeOrder)
    }
    const last = sorted[sorted.length - 1]
    return {
      memoizedStrokes: sorted,
      lastStrokeInfo: {
        id: last._id,
        order: last.strokeOrder,
      },
    }
  }, [stableStrokes])

  return {
    session,
    sessionStatus,
    canEdit,
    isOwner,
    guestKey: localGuestKey || undefined,
    editKey: localEditKey || undefined,
    strokes: memoizedStrokes,
    lastStrokeInfo,
    presence: presence ?? EMPTY_PRESENCE,
    liveStrokes: liveStrokes ?? EMPTY_LIVE_STROKES,
    currentUser,
    selfPresenceId,
    undoRedoAvailability,

    createNewSession,
    addStrokeToSession,
    updateUserPresence,
    setPresenceCadence,
    clearSession,
    undoLastStroke,
    redoLastStroke,
    updateLiveStrokeForUser,
    clearLiveStrokeForUser,

    isLoading: sessionId !== null && sessionStatus === 'loading',
  }
}
