import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react'
import { apiFetch, emitTopic, useApiQuery } from '../lib/api'
import type { Id, PaintLayerRecord } from '../lib/types'
import {
  usePaintingSession,
  type CurrentUser,
  type Stroke,
  type UserPresence,
} from '../hooks/usePaintingSession'
import {
  useSessionImages,
  type AISessionImage,
  type SessionImage,
  type UploadedSessionImage,
} from '../hooks/useSessionImages'
import {
  editorPeerIdsFromPresence,
  useP2PPainting,
  type P2PPaintingResult,
} from '../hooks/useP2PPainting'
import type { Layer } from '../components/ToolPanel'

export type PaintLayerDoc = PaintLayerRecord

export interface PaintLayerUpdateInput {
  layerId: Id<'paintLayers'>
  name?: string
  visible?: boolean
  opacity?: number
  x?: number
  y?: number
  scale?: number
  scaleX?: number
  scaleY?: number
  rotation?: number
}

export interface PaintingEditorControllerOptions {
  sessionId: Id<'paintingSessions'> | null
  pendingUndoStrokeIds?: ReadonlySet<string>
}

export interface PaintingEditorContextValue {
  sessionId: Id<'paintingSessions'> | null
  validSessionId: Id<'paintingSessions'> | null
  sessionReady: boolean
  sessionError: 'not_found' | 'unauthorized' | null
  guestKey: string | undefined
  editKey: string | undefined
  canEdit: boolean
  isOwner: boolean
  session: ReturnType<typeof usePaintingSession>['session']
  sessionStatus: ReturnType<typeof usePaintingSession>['sessionStatus']
  isLoading: boolean

  currentUser: CurrentUser
  selfPresenceId: string | undefined
  presence: UserPresence[]

  rawStrokes: Stroke[]
  strokes: Stroke[]
  lastStrokeInfo: ReturnType<typeof usePaintingSession>['lastStrokeInfo']
  undoRedoAvailability: ReturnType<typeof usePaintingSession>['undoRedoAvailability']

  createNewSession: ReturnType<typeof usePaintingSession>['createNewSession']
  addStrokeToSession: ReturnType<typeof usePaintingSession>['addStrokeToSession']
  updateUserPresence: ReturnType<typeof usePaintingSession>['updateUserPresence']
  setPresenceCadence: ReturnType<typeof usePaintingSession>['setPresenceCadence']
  clearSession: ReturnType<typeof usePaintingSession>['clearSession']
  undoLastStroke: ReturnType<typeof usePaintingSession>['undoLastStroke']
  redoLastStroke: ReturnType<typeof usePaintingSession>['redoLastStroke']

  images: SessionImage[]
  uploadedImages: UploadedSessionImage[]
  aiImages: AISessionImage[]
  isImagesLoading: boolean
  updateImageTransform: ReturnType<typeof useSessionImages>['updateImageTransform']
  updateAIImageTransform: ReturnType<typeof useSessionImages>['updateAIImageTransform']
  deleteImage: ReturnType<typeof useSessionImages>['deleteImage']
  deleteAIImage: ReturnType<typeof useSessionImages>['deleteAIImage']
  addAIGeneratedImage: ReturnType<typeof useSessionImages>['addAIGeneratedImage']

  paintLayers: PaintLayerDoc[] | undefined
  createPaintLayer: (name: string) => Promise<Id<'paintLayers'> | undefined>
  updatePaintLayer: (input: PaintLayerUpdateInput) => Promise<Id<'paintLayers'> | undefined>
  deletePaintLayer: (layerId: Id<'paintLayers'>) => Promise<void>
  reorderLayer: (layerId: string, newOrder: number) => Promise<void>

  layers: Layer[]
  p2p: P2PPaintingResult
}

export function buildEditorLayers({
  paintLayers,
  uploadedImages,
  aiImages,
}: {
  paintLayers: ReadonlyArray<PaintLayerDoc> | undefined
  uploadedImages: ReadonlyArray<UploadedSessionImage>
  aiImages: ReadonlyArray<AISessionImage>
}): Layer[] {
  const allLayers: Layer[] = []

  if (paintLayers && paintLayers.length > 0) {
    paintLayers.forEach((paintLayer) => {
      allLayers.push({
        id: paintLayer._id,
        type: 'paint',
        name: paintLayer.name,
        visible: paintLayer.visible,
        opacity: paintLayer.opacity,
        order: paintLayer.layerOrder,
      })
    })
  }

  uploadedImages.forEach((img, index) => {
    allLayers.push({
      id: img._id,
      type: 'image',
      name: `Upload ${index + 1}`,
      visible: img.opacity > 0,
      opacity: img.opacity,
      order: img.layerOrder,
      thumbnailUrl: img.url || undefined,
    })
  })

  aiImages.forEach((img, index) => {
    allLayers.push({
      id: img._id,
      type: 'ai-image',
      name: `AI Image ${index + 1}`,
      visible: img.opacity > 0,
      opacity: img.opacity,
      order: img.layerOrder,
      thumbnailUrl: img.imageUrl,
    })
  })

  return allLayers
}

export function usePaintingEditorController({
  sessionId,
  pendingUndoStrokeIds,
}: PaintingEditorControllerOptions): PaintingEditorContextValue {
  const {
    session,
    sessionStatus,
    guestKey,
    editKey,
    canEdit,
    isOwner,
    createNewSession,
    presence,
    currentUser,
    selfPresenceId,
    isLoading,
    clearSession,
    undoLastStroke,
    redoLastStroke,
    strokes: rawStrokes,
    undoRedoAvailability,
    lastStrokeInfo,
    addStrokeToSession,
    updateUserPresence,
    setPresenceCadence,
  } = usePaintingSession(sessionId, { includeLiveStrokes: false })

  const sessionReady = !!sessionId && sessionStatus === 'ok'
  const validSessionId = sessionReady ? sessionId : null
  const sessionError: 'not_found' | 'unauthorized' | null =
    sessionId && (sessionStatus === 'not_found' || sessionStatus === 'unauthorized')
      ? sessionStatus
      : null

  const strokes = useMemo(() => {
    if (!pendingUndoStrokeIds || pendingUndoStrokeIds.size === 0) return rawStrokes
    return rawStrokes.filter((stroke) => !pendingUndoStrokeIds.has(stroke._id))
  }, [rawStrokes, pendingUndoStrokeIds])

  const {
    images,
    uploadedImages,
    aiImages,
    isLoading: isImagesLoading,
    updateImageTransform,
    updateAIImageTransform,
    deleteImage,
    deleteAIImage,
    addAIGeneratedImage,
  } = useSessionImages(validSessionId, { guestKey, editKey })

  const { data: paintLayers } = useApiQuery<PaintLayerDoc[]>(
    validSessionId ? `/app/sessions/${validSessionId}/paint-layers` : null,
    {
      scope: validSessionId ?? 'global',
      topics: ['layers'],
      guestKey,
      editKey,
    },
  )

  const ensuredDefaultLayerSessionRef = useRef<Id<'paintingSessions'> | null>(null)
  useEffect(() => {
    if (!validSessionId) {
      ensuredDefaultLayerSessionRef.current = null
      return
    }
    if (!canEdit) return
    if (paintLayers === undefined) return
    if (paintLayers.length > 0) {
      ensuredDefaultLayerSessionRef.current = validSessionId
      return
    }
    if (ensuredDefaultLayerSessionRef.current === validSessionId) return
    ensuredDefaultLayerSessionRef.current = validSessionId
    void apiFetch(`/app/sessions/${validSessionId}/paint-layers/ensure-default`, {
      method: 'POST',
      body: { guestKey, editKey },
      guestKey,
      editKey,
    })
      .then(() => emitTopic(validSessionId, 'layers'))
      .catch((err) => {
        console.error('[PaintingEditor] Failed to ensure default paint layer:', err)
      })
  }, [validSessionId, canEdit, paintLayers, guestKey, editKey])

  const editorPeerIds = useMemo(() => editorPeerIdsFromPresence(presence), [presence])
  const localPeerId = currentUser.id ? currentUser.id.toString() : (selfPresenceId ?? '')
  const p2p = useP2PPainting({
    sessionId: validSessionId,
    userId: localPeerId,
    guestKey,
    editKey,
    enabled: Boolean(localPeerId) && sessionReady && canEdit,
    presence,
    allowedPeerIds: editorPeerIds,
  })

  useEffect(() => {
    setPresenceCadence(p2p.isConnected ? 'coarse' : 'realtime')
  }, [p2p.isConnected, setPresenceCadence])

  const createPaintLayer = useCallback(
    async (name: string) => {
      if (!validSessionId || !canEdit) return undefined
      const res = await apiFetch<{ layerId: Id<'paintLayers'> }>(
        `/app/sessions/${validSessionId}/paint-layers`,
        {
          method: 'POST',
          body: { name, guestKey, editKey },
          guestKey,
          editKey,
        },
      )
      emitTopic(validSessionId, 'layers')
      return res.layerId
    },
    [validSessionId, canEdit, guestKey, editKey],
  )

  const updatePaintLayer = useCallback(
    async (input: PaintLayerUpdateInput) => {
      if (!canEdit) return undefined
      const { layerId, ...rest } = input
      const res = await apiFetch<{ layerId: Id<'paintLayers'> }>(
        `/app/paint-layers/${layerId}`,
        {
          method: 'PATCH',
          body: { ...rest, guestKey, editKey },
          guestKey,
          editKey,
        },
      )
      if (validSessionId) emitTopic(validSessionId, 'layers')
      return res.layerId
    },
    [validSessionId, canEdit, guestKey, editKey],
  )

  const deletePaintLayer = useCallback(
    async (layerId: Id<'paintLayers'>) => {
      if (!isOwner) return
      await apiFetch(`/app/paint-layers/${layerId}`, {
        method: 'DELETE',
        guestKey,
        editKey,
      })
      if (validSessionId) {
        emitTopic(validSessionId, 'layers')
        emitTopic(validSessionId, 'strokes')
      }
    },
    [validSessionId, isOwner, guestKey, editKey],
  )

  const reorderLayer = useCallback(
    async (layerId: string, newOrder: number) => {
      if (!validSessionId || !canEdit) return
      await apiFetch(`/app/sessions/${validSessionId}/layers/reorder`, {
        method: 'POST',
        body: { layerId, newOrder, guestKey, editKey },
        guestKey,
        editKey,
      })
      emitTopic(validSessionId, 'layers')
      emitTopic(validSessionId, 'images')
    },
    [validSessionId, canEdit, guestKey, editKey],
  )

  const layers = useMemo(
    () => buildEditorLayers({ paintLayers, uploadedImages, aiImages }),
    [paintLayers, uploadedImages, aiImages],
  )

  return useMemo(
    () => ({
      sessionId,
      validSessionId,
      sessionReady,
      sessionError,
      guestKey,
      editKey,
      canEdit,
      isOwner,
      session,
      sessionStatus,
      isLoading,
      currentUser,
      selfPresenceId,
      presence,
      rawStrokes,
      strokes,
      lastStrokeInfo,
      undoRedoAvailability,
      createNewSession,
      addStrokeToSession,
      updateUserPresence,
      setPresenceCadence,
      clearSession,
      undoLastStroke,
      redoLastStroke,
      images,
      uploadedImages,
      aiImages,
      isImagesLoading,
      updateImageTransform,
      updateAIImageTransform,
      deleteImage,
      deleteAIImage,
      addAIGeneratedImage,
      paintLayers,
      createPaintLayer,
      updatePaintLayer,
      deletePaintLayer,
      reorderLayer,
      layers,
      p2p,
    }),
    [
      sessionId,
      validSessionId,
      sessionReady,
      sessionError,
      guestKey,
      editKey,
      canEdit,
      isOwner,
      session,
      sessionStatus,
      isLoading,
      currentUser,
      selfPresenceId,
      presence,
      rawStrokes,
      strokes,
      lastStrokeInfo,
      undoRedoAvailability,
      createNewSession,
      addStrokeToSession,
      updateUserPresence,
      setPresenceCadence,
      clearSession,
      undoLastStroke,
      redoLastStroke,
      images,
      uploadedImages,
      aiImages,
      isImagesLoading,
      updateImageTransform,
      updateAIImageTransform,
      deleteImage,
      deleteAIImage,
      addAIGeneratedImage,
      paintLayers,
      createPaintLayer,
      updatePaintLayer,
      deletePaintLayer,
      reorderLayer,
      layers,
      p2p,
    ],
  )
}

const PaintingEditorContext = createContext<PaintingEditorContextValue | null>(null)

export function PaintingEditorProvider({
  value,
  children,
}: {
  value: PaintingEditorContextValue
  children?: ReactNode
}) {
  return (
    <PaintingEditorContext.Provider value={value}>
      {children}
    </PaintingEditorContext.Provider>
  )
}

export function usePaintingEditor(): PaintingEditorContextValue {
  const ctx = useContext(PaintingEditorContext)
  if (!ctx) {
    throw new Error('usePaintingEditor must be used within a PaintingEditorProvider')
  }
  return ctx
}

export { PaintingEditorContext }
