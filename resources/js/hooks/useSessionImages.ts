import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { apiFetch, emitTopic, useApiQuery } from '../lib/api'
import type { Id } from '../lib/types'
import { getEditKey, getGuestKey, subscribeEditKeys } from '../utils/guestKey'

export interface ImageTransformUpdate {
  x?: number
  y?: number
  scale?: number
  scaleX?: number
  scaleY?: number
  rotation?: number
  opacity?: number
}

export interface UploadedSessionImage {
  _id: Id<'uploadedImages'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  userId?: Id<'users'>
  storageId: Id<'_storage'>
  filename: string
  mimeType: string
  width: number
  height: number
  x: number
  y: number
  scale: number
  scaleX?: number
  scaleY?: number
  rotation: number
  opacity: number
  layerOrder: number
  url?: string | null
  type?: 'uploaded'
}

export interface AISessionImage {
  _id: Id<'aiGeneratedImages'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  imageUrl: string
  url: string
  width: number
  height: number
  x: number
  y: number
  scale: number
  scaleX?: number
  scaleY?: number
  rotation: number
  opacity: number
  layerOrder: number
  createdAt: number
  type: 'ai-generated'
}

export type SessionImage = UploadedSessionImage | AISessionImage

export interface RawSessionImageRecord {
  _id: string
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  userId?: Id<'users'>
  storageId?: Id<'_storage'> | null
  filename?: string
  mimeType?: string
  imageUrl?: string
  url?: string | null
  width: number
  height: number
  x: number
  y: number
  scale: number
  scaleX?: number
  scaleY?: number
  rotation: number
  opacity: number
  layerOrder: number
  createdAt?: number
  type?: 'uploaded' | 'ai-generated'
}

export interface PartitionedSessionImages {
  images: SessionImage[]
  uploadedImages: UploadedSessionImage[]
  aiImages: AISessionImage[]
}

export interface UseSessionImagesOptions {
  guestKey?: string
  editKey?: string
}

export interface AddAIGeneratedImageInput {
  storageId: Id<'_storage'>
  imageUrl?: string
  width: number
  height: number
  canvasWidth?: number
  canvasHeight?: number
}

const EMPTY_IMAGES: SessionImage[] = []
const EMPTY_UPLOADED_IMAGES: UploadedSessionImage[] = []
const EMPTY_AI_IMAGES: AISessionImage[] = []

export function partitionSessionImages(
  rawImages: ReadonlyArray<RawSessionImageRecord> | undefined,
): PartitionedSessionImages {
  if (!rawImages || rawImages.length === 0) {
    return {
      images: EMPTY_IMAGES,
      uploadedImages: EMPTY_UPLOADED_IMAGES,
      aiImages: EMPTY_AI_IMAGES,
    }
  }

  const images: SessionImage[] = []
  const uploadedImages: UploadedSessionImage[] = []
  const aiImages: AISessionImage[] = []

  for (const raw of rawImages) {
    if (raw.type === 'ai-generated') {
      const resolvedUrl = raw.imageUrl ?? raw.url ?? ''
      const aiImage: AISessionImage = {
        _id: raw._id as Id<'aiGeneratedImages'>,
        _creationTime: raw._creationTime,
        sessionId: raw.sessionId,
        imageUrl: resolvedUrl,
        url: raw.url ?? resolvedUrl,
        width: raw.width,
        height: raw.height,
        x: raw.x,
        y: raw.y,
        scale: raw.scale,
        scaleX: raw.scaleX,
        scaleY: raw.scaleY,
        rotation: raw.rotation,
        opacity: raw.opacity,
        layerOrder: raw.layerOrder,
        createdAt: raw.createdAt ?? raw._creationTime,
        type: 'ai-generated',
      }
      aiImages.push(aiImage)
      images.push(aiImage)
    } else {
      const uploadedImage: UploadedSessionImage = {
        _id: raw._id as Id<'uploadedImages'>,
        _creationTime: raw._creationTime,
        sessionId: raw.sessionId,
        userId: raw.userId,
        storageId: raw.storageId as Id<'_storage'>,
        filename: raw.filename ?? '',
        mimeType: raw.mimeType ?? 'image/png',
        width: raw.width,
        height: raw.height,
        x: raw.x,
        y: raw.y,
        scale: raw.scale,
        scaleX: raw.scaleX,
        scaleY: raw.scaleY,
        rotation: raw.rotation,
        opacity: raw.opacity,
        layerOrder: raw.layerOrder,
        url: raw.url ?? undefined,
        type: 'uploaded',
      }
      uploadedImages.push(uploadedImage)
      images.push(uploadedImage)
    }
  }

  return {
    images,
    uploadedImages: uploadedImages.length > 0 ? uploadedImages : EMPTY_UPLOADED_IMAGES,
    aiImages: aiImages.length > 0 ? aiImages : EMPTY_AI_IMAGES,
  }
}

export function useSessionImages(
  sessionId: Id<'paintingSessions'> | null,
  options?: UseSessionImagesOptions,
) {
  const guestKey =
    options && 'guestKey' in options ? options.guestKey : getGuestKey(sessionId) || undefined
  const storedEditKey = useSyncExternalStore(
    subscribeEditKeys,
    () => getEditKey(sessionId),
    () => null,
  )
  const editKey = options && 'editKey' in options ? options.editKey : storedEditKey || undefined

  const { data: rawImages, isLoading } = useApiQuery<RawSessionImageRecord[]>(
    sessionId ? `/app/sessions/${sessionId}/images` : null,
    {
      scope: sessionId ?? 'global',
      topics: ['images', 'layers'],
      guestKey,
      editKey,
    },
  )

  const { images, uploadedImages, aiImages } = useMemo(
    () => partitionSessionImages(rawImages),
    [rawImages],
  )

  const notifyImages = useCallback(() => {
    if (sessionId) {
      emitTopic(sessionId, 'images')
    }
  }, [sessionId])

  const updateImageTransform = useCallback(
    async (imageId: Id<'uploadedImages'>, transform: ImageTransformUpdate) => {
      await apiFetch(`/app/images/${imageId}`, {
        method: 'PATCH',
        body: { ...transform, guestKey, editKey },
        guestKey,
        editKey,
      })
      notifyImages()
    },
    [guestKey, editKey, notifyImages],
  )

  const moveImage = useCallback(
    async (imageId: Id<'uploadedImages'>, x: number, y: number) => {
      await updateImageTransform(imageId, { x, y })
    },
    [updateImageTransform],
  )

  const scaleImage = useCallback(
    async (imageId: Id<'uploadedImages'>, scale: number) => {
      await updateImageTransform(imageId, { scale })
    },
    [updateImageTransform],
  )

  const rotateImage = useCallback(
    async (imageId: Id<'uploadedImages'>, rotation: number) => {
      await updateImageTransform(imageId, { rotation })
    },
    [updateImageTransform],
  )

  const setImageOpacity = useCallback(
    async (imageId: Id<'uploadedImages'>, opacity: number) => {
      await updateImageTransform(imageId, { opacity })
    },
    [updateImageTransform],
  )

  const updateAIImageTransform = useCallback(
    async (imageId: Id<'aiGeneratedImages'>, transform: ImageTransformUpdate) => {
      await apiFetch(`/app/ai-images/${imageId}`, {
        method: 'PATCH',
        body: { ...transform, guestKey, editKey },
        guestKey,
        editKey,
      })
      notifyImages()
    },
    [guestKey, editKey, notifyImages],
  )

  const changeLayerOrder = useCallback(
    async (imageId: Id<'uploadedImages'>, newLayerOrder: number) => {
      await apiFetch(`/app/images/${imageId}`, {
        method: 'PATCH',
        body: { layerOrder: newLayerOrder, guestKey, editKey },
        guestKey,
        editKey,
      })
      notifyImages()
      if (sessionId) emitTopic(sessionId, 'layers')
    },
    [guestKey, editKey, notifyImages, sessionId],
  )

  const deleteImage = useCallback(
    async (imageId: Id<'uploadedImages'>) => {
      await apiFetch(`/app/images/${imageId}`, {
        method: 'DELETE',
        guestKey,
        editKey,
      })
      notifyImages()
      if (sessionId) {
        emitTopic(sessionId, 'layers')
        emitTopic(sessionId, 'strokes')
      }
    },
    [guestKey, editKey, notifyImages, sessionId],
  )

  const deleteAIImage = useCallback(
    async (imageId: Id<'aiGeneratedImages'>) => {
      await apiFetch(`/app/ai-images/${imageId}`, {
        method: 'DELETE',
        guestKey,
        editKey,
      })
      notifyImages()
      if (sessionId) {
        emitTopic(sessionId, 'layers')
        emitTopic(sessionId, 'strokes')
      }
    },
    [guestKey, editKey, notifyImages, sessionId],
  )

  const addAIGeneratedImage = useCallback(
    async (args: AddAIGeneratedImageInput) => {
      if (!sessionId) return undefined
      const res = await apiFetch<{ imageId: Id<'aiGeneratedImages'> }>(
        `/app/sessions/${sessionId}/ai-images`,
        {
          method: 'POST',
          body: { ...args, guestKey, editKey },
          guestKey,
          editKey,
        },
      )
      notifyImages()
      emitTopic(sessionId, 'layers')
      emitTopic(sessionId, 'ai')
      return res.imageId
    },
    [sessionId, guestKey, editKey, notifyImages],
  )

  return {
    images,
    uploadedImages,
    aiImages,
    isLoading: sessionId !== null && isLoading && rawImages === undefined,
    moveImage,
    scaleImage,
    rotateImage,
    setImageOpacity,
    updateImageTransform,
    updateAIImageTransform,
    changeLayerOrder,
    deleteImage,
    deleteAIImage,
    addAIGeneratedImage,
  }
}
