export type TableName =
  | 'paintingSessions'
  | 'strokes'
  | 'deletedStrokes'
  | 'paintLayers'
  | 'uploadedImages'
  | 'aiGeneratedImages'
  | 'imageUploadIntents'
  | 'userPresence'
  | 'liveStrokes'
  | 'viewerStates'
  | 'webrtcSignals'
  | 'users'
  | 'aiGenerations'
  | 'imageMerges'
  | 'backgroundRemovals'
  | 'tokenTransactions'
  | 'polarPurchases'
  | 'userPrompts'
  | '_storage'

export type Id<_T extends TableName = TableName> = string

export interface AppUser {
  _id: Id<'users'>
  name: string
  email: string
  tokens: number
  lifetimeTokensUsed: number
  createdAt: number
  updatedAt: number
}

export interface SanitizedSession {
  _id: Id<'paintingSessions'>
  _creationTime: number
  name?: string
  createdBy?: Id<'users'>
  hasGuestOwner: boolean
  hasEditLink: boolean
  isPublic: boolean
  canvasWidth: number
  canvasHeight: number
  strokeCounter: number
  paintLayerOrder?: number
  paintLayerVisible?: boolean
  backgroundImage?: string
  thumbnailUrl?: string
  lastModified?: number
  deletedStrokeCount?: number
  lastDeletedStrokeOrder?: number
  lastAction?: string
  lastClearBatchId?: string
  aiPrompts?: string[]
  deletedAt?: number
}

export interface PaintLayerRecord {
  _id: Id<'paintLayers'>
  _creationTime: number
  sessionId: Id<'paintingSessions'>
  name: string
  layerOrder: number
  visible: boolean
  opacity: number
  x?: number
  y?: number
  scale?: number
  scaleX?: number
  scaleY?: number
  rotation?: number
  createdBy?: Id<'users'>
  createdAt: number
}

export interface TokenBalance {
  tokens: number
  lifetimeUsed: number
}

export interface TokenPackage {
  id: '50_tokens' | '125_tokens'
  name: string
  tokens: number
  price: number
  currency: string
  pricePerToken: number
}

export interface AiGenerationFeedItem {
  _id: Id<'aiGenerations'>
  prompt?: string
  resultImageUrl: string
  generatedImageId: Id<'_storage'>
  provider?: 'replicate' | 'gemini'
  createdAt: number
}

export interface UserPromptItem {
  prompt: string
  usageCount: number
  lastUsed: number
}

export interface InertiaRuntimeConfig {
  reverbKey: string | null
  reverbHost: string
  reverbPort: number
  reverbScheme: string
  posthogKey: string | null
  posthogHost: string
  hideAdminPanel: boolean
}

export interface InertiaSharedProps {
  name: string
  status: string | null
  auth: {
    user: AppUser | null
    authDisabled: boolean
  }
  runtime: InertiaRuntimeConfig
  [key: string]: unknown
}

export const MAX_PROMPT_LENGTH = 2000
