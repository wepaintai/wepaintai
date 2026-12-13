import React, { useRef, useState, useCallback } from 'react'
import { Upload, X } from 'lucide-react'
import { apiFetch, emitTopic } from '../lib/api'
import type { Id } from '../lib/types'
import { uploadImageFile, validateImageFile, ACCEPTED_TYPES, type UploadIntent } from '../utils/imageUpload'
import { getEditKey, getGuestKey } from '../utils/guestKey'

interface ImageUploadModalProps {
  sessionId: Id<"paintingSessions"> | null
  onImageUploaded?: (imageId: Id<"uploadedImages">) => void
  onClose: (uploaded?: boolean) => void
  canvasWidth?: number
  canvasHeight?: number
}



export function ImageUploadModal({ 
  sessionId, 
  onImageUploaded, 
  onClose,
  canvasWidth = 800,
  canvasHeight = 600
}: ImageUploadModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  
  const createUploadIntent = useCallback(
    async (args: { sessionId: Id<'paintingSessions'>; guestKey?: string; editKey?: string }) =>
      apiFetch<UploadIntent>(`/app/sessions/${args.sessionId}/upload-intents`, {
        method: 'POST',
        body: { guestKey: args.guestKey, editKey: args.editKey },
        guestKey: args.guestKey,
        editKey: args.editKey,
      }),
    [],
  )

  const commitImageUpload = useCallback(
    async (args: {
      sessionId: Id<'paintingSessions'>
      intentId: Id<'imageUploadIntents'>
      uploadToken: string
      filename: string
      x: number
      y: number
      canvasWidth?: number
      canvasHeight?: number
      guestKey?: string
      editKey?: string
    }) => {
      const res = await apiFetch<{ imageId: Id<'uploadedImages'> }>(
        `/app/sessions/${args.sessionId}/images/commit`,
        {
          method: 'POST',
          body: args,
          guestKey: args.guestKey,
          editKey: args.editKey,
        },
      )
      emitTopic(args.sessionId, 'images')
      return res.imageId
    },
    [],
  )

  const handleFileSelect = useCallback(async (file: File) => {
    console.log('File selected:', file.name, 'Type:', file.type, 'Size:', file.size)
    
    // Validate file using shared utility
    const validation = validateImageFile(file)
    if (!validation.valid) {
      setError(validation.error || 'Invalid file')
      return
    }

    setError(null)
    setSelectedFile(file)
    
    // Generate preview
    const reader = new FileReader()
    reader.onload = (e) => setPreview(e.target?.result as string)
    reader.readAsDataURL(file)
  }, [])

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) {
      handleFileSelect(file)
    }
  }, [handleFileSelect])

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    
    const file = e.dataTransfer.files[0]
    if (file) {
      // handleFileSelect validates against the shared ACCEPTED_TYPES allowlist
      handleFileSelect(file)
    }
  }, [handleFileSelect])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
  }, [])



  const handleUpload = async () => {
    if (!selectedFile || !sessionId) return
    
    setIsUploading(true)
    setError(null)

    try {
      const result = await uploadImageFile(
        selectedFile,
        {
          sessionId,
          guestKey: getGuestKey(sessionId) || undefined,
          editKey: getEditKey(sessionId) || undefined,
          canvasWidth,
          canvasHeight,
          onImageUploaded,
        },
        createUploadIntent,
        commitImageUpload
      )

      if (result.success) {
        onClose(true)
      } else {
        setError(result.error || 'Failed to upload image. Please try again.')
      }
    } catch (err) {
      console.error('Upload error:', err)
      setError('Failed to upload image. Please try again.')
    } finally {
      setIsUploading(false)
    }
  }

  // Handle ESC key
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isUploading) {
        onClose()
      }
    }
    
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, isUploading])

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50">
      <div className="bg-black/90 backdrop-blur-md border border-white/20 p-6 rounded-lg shadow-lg max-w-md w-full mx-4">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-white">Upload Image</h3>
          <button
            onClick={() => onClose(false)}
            disabled={isUploading}
            className="p-1 hover:bg-white/20 rounded-sm transition-colors text-white/70 hover:text-white disabled:opacity-50"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_TYPES.join(',')}
          onChange={handleInputChange}
          className="hidden"
        />
        
        {!selectedFile ? (
          <div
            onClick={() => fileInputRef.current?.click()}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            className={`
              w-full p-8 border-2 border-dashed rounded-lg cursor-pointer
              transition-colors duration-200
              ${isDragging 
                ? 'border-blue-400 bg-blue-400/10' 
                : 'border-white/20 hover:border-blue-400/50'
              }
            `}
          >
            <Upload className="w-8 h-8 mx-auto mb-3 text-white/60" />
            <p className="text-sm text-center text-white/70">
              Click to select or drag and drop
            </p>
            <p className="text-xs text-center text-white/60 mt-2">
              PNG, JPG, GIF, WebP • Max 5MB
            </p>
            <p className="text-xs text-center text-white/70 mt-1">
              Images larger than 4096px are automatically resized
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {preview && (
              <div className="relative">
                <img 
                  src={preview} 
                  alt="Preview" 
                  className="w-full h-48 object-contain rounded bg-white/10"
                />
              </div>
            )}
            <div className="space-y-1">
              <p className="text-sm font-medium truncate text-white">{selectedFile.name}</p>
              <p className="text-xs text-white/60">
                {(selectedFile.size / 1024 / 1024).toFixed(2)} MB
              </p>
            </div>
            
            <div className="flex gap-2">
              <button
                onClick={handleUpload}
                disabled={isUploading}
                className="flex-1 px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50 transition-colors"
              >
                {isUploading ? 'Uploading...' : 'Upload'}
              </button>
              <button
                onClick={() => {
                  setSelectedFile(null)
                  setPreview(null)
                  setError(null)
                }}
                disabled={isUploading}
                className="px-4 py-2 border border-white/20 text-white rounded hover:bg-white/10 transition-colors"
              >
                Change
              </button>
            </div>
          </div>
        )}
        
        {error && (
          <div className="mt-4 p-3 bg-red-500/20 border border-red-500/40 rounded">
            <p className="text-sm text-red-400">{error}</p>
          </div>
        )}
      </div>
    </div>
  )
}
