import { describe, expect, test } from 'vitest'
import type { Id } from '../lib/types'
import { partitionSessionImages, type RawSessionImageRecord } from './useSessionImages'

describe('partitionSessionImages', () => {
  test('returns stable empty arrays for undefined or empty payloads', () => {
    const emptyFromUndefined = partitionSessionImages(undefined)
    const emptyFromArray = partitionSessionImages([])

    expect(emptyFromUndefined.images).toEqual([])
    expect(emptyFromUndefined.uploadedImages).toEqual([])
    expect(emptyFromUndefined.aiImages).toEqual([])

    expect(emptyFromArray.images).toBe(emptyFromUndefined.images)
    expect(emptyFromArray.uploadedImages).toBe(emptyFromUndefined.uploadedImages)
    expect(emptyFromArray.aiImages).toBe(emptyFromUndefined.aiImages)
  })

  test('partitions mixed uploaded and AI images while preserving layerOrder and all fields', () => {
    const sessionId = 'session_1' as Id<'paintingSessions'>
    const raw: RawSessionImageRecord[] = [
      {
        _id: 'upload_1',
        _creationTime: 100,
        sessionId,
        storageId: 'storage_1' as Id<'_storage'>,
        filename: 'photo.png',
        mimeType: 'image/png',
        width: 800,
        height: 600,
        x: 400,
        y: 300,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 1,
        url: 'https://cdn.example/photo.png',
        type: 'uploaded',
      },
      {
        _id: 'ai_1',
        _creationTime: 200,
        sessionId,
        storageId: null,
        filename: 'ai-generated.png',
        mimeType: 'image/png',
        imageUrl: 'https://cdn.example/ai-1.png',
        url: 'https://cdn.example/ai-1.png',
        width: 1024,
        height: 768,
        x: 500,
        y: 350,
        scale: 0.75,
        scaleX: 0.8,
        scaleY: 0.7,
        rotation: 15,
        opacity: 0.9,
        layerOrder: 2,
        createdAt: 201,
        type: 'ai-generated',
      },
      {
        _id: 'ai_2',
        _creationTime: 300,
        sessionId,
        storageId: null,
        filename: 'ai-generated.png',
        mimeType: 'image/png',
        imageUrl: 'https://cdn.example/ai-2.png',
        url: 'https://cdn.example/ai-2.png',
        width: 512,
        height: 512,
        x: 256,
        y: 256,
        scale: 1,
        rotation: 0,
        opacity: 1,
        layerOrder: 4,
        createdAt: 301,
        type: 'ai-generated',
      },
    ]

    const result = partitionSessionImages(raw)

    expect(result.images.map((i) => i._id)).toEqual(['upload_1', 'ai_1', 'ai_2'])
    expect(result.uploadedImages).toHaveLength(1)
    expect(result.uploadedImages[0]).toMatchObject({
      _id: 'upload_1',
      filename: 'photo.png',
      url: 'https://cdn.example/photo.png',
      layerOrder: 1,
      type: 'uploaded',
    })

    expect(result.aiImages).toHaveLength(2)
    expect(result.aiImages[0]).toEqual({
      _id: 'ai_1',
      _creationTime: 200,
      sessionId,
      imageUrl: 'https://cdn.example/ai-1.png',
      url: 'https://cdn.example/ai-1.png',
      width: 1024,
      height: 768,
      x: 500,
      y: 350,
      scale: 0.75,
      scaleX: 0.8,
      scaleY: 0.7,
      rotation: 15,
      opacity: 0.9,
      layerOrder: 2,
      createdAt: 201,
      type: 'ai-generated',
    })
    expect(result.aiImages[1].layerOrder).toBe(4)
  })
})
