import React from 'react'
import { X, Plus, Search, Trash2, Edit2, Image as ImageIcon } from 'lucide-react'
import { apiFetch, emitTopic, useApiQuery } from '../lib/api'
import type { Id } from '../lib/types'

interface LibraryModalProps {
  isOpen: boolean
  onClose: () => void
  onCreateNew: () => void
  /** Client-side session switch (avoids a full page reload when provided) */
  onOpenSession?: (sessionId: Id<'paintingSessions'>) => void
}

interface SessionWithThumbnail {
  _id: Id<"paintingSessions">
  _creationTime: number
  name?: string
  thumbnailUrl?: string
  lastModified?: number
  strokeCounter: number
}

export function LibraryModal({ isOpen, onClose, onCreateNew, onOpenSession }: LibraryModalProps) {
  const [searchQuery, setSearchQuery] = React.useState('')
  const [editingSessionId, setEditingSessionId] = React.useState<Id<"paintingSessions"> | null>(null)
  const [editingName, setEditingName] = React.useState('')
  const [deletingSessionId, setDeletingSessionId] = React.useState<Id<"paintingSessions"> | null>(null)
  const [recentlyDeleted, setRecentlyDeleted] = React.useState<{ sessionId: Id<"paintingSessions">; name: string } | null>(null)
  const [restoreError, setRestoreError] = React.useState<string | null>(null)
  const undoTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const deleteConfirmTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const { data: sessionsData, refetch } = useApiQuery<SessionWithThumbnail[]>(
    isOpen ? '/app/sessions' : null,
    { scope: 'global', topics: ['library'] },
  )
  const sessions = sessionsData ?? []

  const updateSessionName = async (args: { sessionId: Id<'paintingSessions'>; name: string }) => {
    await apiFetch(`/app/sessions/${args.sessionId}/name`, {
      method: 'PATCH',
      body: { name: args.name },
    })
    emitTopic(args.sessionId, 'session')
    emitTopic('global', 'library')
    await refetch()
  }

  const deleteSession = async (args: { sessionId: Id<'paintingSessions'> }) => {
    await apiFetch(`/app/sessions/${args.sessionId}`, { method: 'DELETE' })
    emitTopic(args.sessionId, 'session')
    emitTopic('global', 'library')
    await refetch()
  }

  const restoreSession = async (args: { sessionId: Id<'paintingSessions'> }) => {
    const res = await apiFetch<{ status?: 'restored' | 'expired' | 'not_found' }>(
      `/app/sessions/${args.sessionId}/restore`,
      { method: 'POST' },
    )
    emitTopic(args.sessionId, 'session')
    emitTopic('global', 'library')
    await refetch()
    return res
  }

  const createTestSession = async (args: {
    name: string
    canvasWidth: number
    canvasHeight: number
    isPublic: boolean
  }): Promise<Id<'paintingSessions'>> => {
    const res = await apiFetch<{ sessionId: Id<'paintingSessions'> }>('/app/sessions', {
      method: 'POST',
      body: args,
    })
    emitTopic('global', 'library')
    return res.sessionId
  }

  React.useEffect(() => () => {
    if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
    if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
  }, [])

  const filteredSessions = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((session: SessionWithThumbnail) => {
      const name = session.name || 'Untitled'
      return name.toLowerCase().includes(q)
    })
  }, [sessions, searchQuery])

  const handleOpenSession = (sessionId: Id<"paintingSessions">) => {
    if (onOpenSession) {
      // Client-side switch — no full page reload
      onOpenSession(sessionId)
    } else {
      // Fallback: full page navigation
      window.location.href = `/?session=${sessionId}`
    }
    onClose()
  }

  const handleStartEdit = (session: SessionWithThumbnail) => {
    setEditingSessionId(session._id)
    setEditingName(session.name || 'Untitled')
  }

  const handleSaveEdit = async () => {
    if (editingSessionId && editingName.trim()) {
      await updateSessionName({
        sessionId: editingSessionId,
        name: editingName.trim()
      })
      setEditingSessionId(null)
      setEditingName('')
    }
  }

  const handleCancelEdit = () => {
    setEditingSessionId(null)
    setEditingName('')
  }

  const handleDelete = async (sessionId: Id<"paintingSessions">) => {
    if (deletingSessionId === sessionId) {
      // Confirm delete (soft delete server-side; undoable via the toast below)
      const session = sessions.find((s: SessionWithThumbnail) => s._id === sessionId)
      await deleteSession({ sessionId })
      setDeletingSessionId(null)
      if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
      setRecentlyDeleted({ sessionId, name: session?.name || 'Untitled' })
      undoTimeoutRef.current = setTimeout(() => setRecentlyDeleted(null), 8000)
    } else {
      // First click - set as pending delete
      setDeletingSessionId(sessionId)
      if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
      // Reset after 3 seconds
      deleteConfirmTimeoutRef.current = setTimeout(() => setDeletingSessionId(null), 3000)
    }
  }

  const handleUndoDelete = async () => {
    if (!recentlyDeleted) return
    if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
    setRestoreError(null)
    try {
      const res = await restoreSession({ sessionId: recentlyDeleted.sessionId })
      if (res?.status === 'expired') {
        setRestoreError('This painting has already expired and could not be restored.')
      } else if (res?.status === 'not_found') {
        setRestoreError('Painting could not be found.')
      }
    } catch {
      setRestoreError('Could not restore painting. Please try again.')
    } finally {
      setRecentlyDeleted(null)
    }
  }

  const handleCreateNew = async () => {
    try {
      console.log('[LibraryModal] Creating new session...')
      const newSessionId = await createTestSession({
        name: 'New Canvas',
        canvasWidth: 800,
        canvasHeight: 600,
        isPublic: false
      })
      console.log('[LibraryModal] Created session:', newSessionId)

      // Navigate to the new session
      if (onOpenSession) {
        onOpenSession(newSessionId)
        onClose()
      } else {
        window.location.href = `/?session=${newSessionId}`
      }
    } catch (error) {
      console.error('[LibraryModal] Error creating session:', error)
      // Fallback to the original behavior
      onCreateNew()
      onClose()
    }
  }

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center">
      {/* Backdrop */}
      <div 
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={onClose}
      />
      
      {/* Modal */}
      <div className="relative bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl w-full max-w-4xl max-h-[80vh] mx-4 flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-white/20">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <ImageIcon className="w-5 h-5" />
            My Library
          </h2>
          <button
            onClick={onClose}
            className="p-3 -m-2 hover:bg-white/20 rounded transition-colors"
            aria-label="Close modal"
          >
            <X className="w-5 h-5 text-white/60" />
          </button>
        </div>

        {/* Search Bar */}
        <div className="p-4 border-b border-white/10">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-white/40" />
            <input
              type="text"
              placeholder="Search paintings..."
              aria-label="Search paintings"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2 bg-white/10 border border-white/20 rounded-lg text-white placeholder-white/60 focus:outline-none focus:border-white/40 transition-colors"
            />
          </div>
          
          {/* Debug Info (temporary) - Hidden */}
          {/* {debugInfo && (
            <div className="mt-2 p-2 bg-yellow-900/20 border border-yellow-600/20 rounded text-xs text-yellow-200">
              <div className="flex items-center gap-1 mb-1">
                <Bug className="w-3 h-3" />
                <span className="font-semibold">Debug Info:</span>
              </div>
              <div>User: {debugInfo.user?.email || 'Not found'}</div>
              <div>User ID: {debugInfo.user?._id || 'N/A'}</div>
              <div>Your sessions: {debugInfo.userSessionCount || 0}</div>
              <div>Recent sessions in DB: {debugInfo.allSessionsInfo?.length || 0}</div>
              {debugInfo.allSessionsInfo && debugInfo.allSessionsInfo.length > 0 && (
                <div className="mt-1">
                  <div className="font-semibold">First session owner: {debugInfo.allSessionsInfo[0].createdBy || 'null'}</div>
                </div>
              )}
            </div>
          )} */}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4">
          {/* Create New Button */}
          <button
            onClick={handleCreateNew}
            className="w-full mb-4 p-8 bg-white/5 hover:bg-white/10 border-2 border-dashed border-white/20 hover:border-white/40 rounded-lg transition-all flex flex-col items-center justify-center gap-2 group"
          >
            <Plus className="w-8 h-8 text-white/60 group-hover:text-white/80 transition-colors" />
            <span className="text-white/70 group-hover:text-white/90 transition-colors">Create New Canvas</span>
          </button>

          {/* Sessions Grid */}
          {filteredSessions.length === 0 ? (
            <div className="text-center py-8 text-white/70">
              {searchQuery ? 'No paintings found matching your search.' : 'No paintings yet. Create your first one!'}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              {filteredSessions.map((session) => (
                <div
                  key={session._id}
                  className="group relative bg-white/5 hover:bg-white/10 border border-white/10 hover:border-white/20 rounded-lg overflow-hidden transition-all"
                >
                  {/* Thumbnail */}
                  <div
                    onClick={() => handleOpenSession(session._id)}
                    className="aspect-video bg-white/5 cursor-pointer relative overflow-hidden"
                  >
                    {session.thumbnailUrl ? (
                      <img
                        src={session.thumbnailUrl}
                        alt={session.name || 'Untitled'}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <ImageIcon className="w-12 h-12 text-white/20" />
                      </div>
                    )}
                  </div>

                  {/* Info */}
                  <div className="p-3">
                    {editingSessionId === session._id ? (
                      <div className="flex items-center gap-3">
                        <input
                          type="text"
                          value={editingName}
                          onChange={(e) => setEditingName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleSaveEdit()
                            if (e.key === 'Escape') handleCancelEdit()
                          }}
                          className="flex-1 px-2 py-1 bg-white/10 border border-white/20 rounded text-sm text-white focus:outline-none focus:border-white/40"
                          autoFocus
                        />
                        <button
                          onClick={handleSaveEdit}
                          className="p-3 -m-1.5 hover:bg-white/20 rounded text-green-400"
                          aria-label="Save name"
                        >
                          ✓
                        </button>
                        <button
                          onClick={handleCancelEdit}
                          className="p-3 -m-1.5 hover:bg-white/20 rounded text-red-400"
                          aria-label="Cancel rename"
                        >
                          ✗
                        </button>
                      </div>
                    ) : (
                      <>
                        <h3 className="font-medium text-white/80 truncate mb-1">
                          {session.name || 'Untitled'}
                        </h3>
                        <p className="text-xs text-white/70">
                          {new Date(session._creationTime).toLocaleDateString()}
                        </p>
                      </>
                    )}
                  </div>

                  {/* Actions */}
                  {editingSessionId !== session._id && (
                    <div className="absolute top-2 left-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity flex gap-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleStartEdit(session)
                        }}
                        className="p-3.5 bg-black/60 backdrop-blur-sm hover:bg-black/80 rounded transition-colors"
                        title="Rename"
                        aria-label={`Rename ${session.name || 'Untitled'}`}
                      >
                        <Edit2 className="w-3.5 h-3.5 text-white/70" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDelete(session._id)
                        }}
                        className={`p-3.5 backdrop-blur-sm rounded transition-colors ${
                          deletingSessionId === session._id
                            ? 'bg-red-600/80 hover:bg-red-600'
                            : 'bg-black/60 hover:bg-black/80'
                        }`}
                        title={deletingSessionId === session._id ? 'Click again to confirm' : 'Delete'}
                        aria-label={
                          deletingSessionId === session._id
                            ? 'Click again to confirm delete'
                            : `Delete ${session.name || 'Untitled'}`
                        }
                      >
                        <Trash2 className="w-3.5 h-3.5 text-white/70" />
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer note */}
        <div className="px-4 py-2 border-t border-white/10 text-xs text-white/70">
          Shows paintings you own.
        </div>

        {/* Undo-delete toast */}
        {recentlyDeleted && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3 px-4 py-2 bg-black/90 border border-white/20 rounded-lg shadow-xl">
            <span className="text-sm text-white/80">
              Deleted "{recentlyDeleted.name}"
            </span>
            <button
              onClick={handleUndoDelete}
              className="text-sm font-medium text-blue-400 hover:text-blue-300 transition-colors"
            >
              Undo
            </button>
          </div>
        )}
        {restoreError && !recentlyDeleted && (
          <div
            role="alert"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3 px-4 py-2 bg-red-950/95 border border-red-400/40 rounded-lg shadow-xl"
          >
            <span className="text-sm text-red-200">{restoreError}</span>
            <button
              onClick={() => setRestoreError(null)}
              className="text-xs text-red-300 hover:text-white"
              aria-label="Dismiss"
            >
              ✕
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
