import React from 'react'
import { X, Plus, Search, Trash2, Edit2, Image as ImageIcon, Loader2 } from 'lucide-react'
import { useQuery, useMutation } from 'convex/react'
import { api } from '../../convex/_generated/api'
import { Id } from '../../convex/_generated/dataModel'
import { getErrorMessage } from '../utils/errorMessage'
import { useAuthState } from '../lib/auth-client'
import { Modal } from './Modal'

interface LibraryModalProps {
  isOpen: boolean
  onClose: () => void
  onCreateNew: () => void
  /** Client-side session switch (avoids a full page reload when provided) */
  onOpenSession?: (sessionId: Id<'paintingSessions'>) => void
}

interface SessionWithThumbnail {
  _id: Id<'paintingSessions'>
  _creationTime: number
  name?: string
  thumbnailUrl?: string
  lastModified?: number
  strokeCounter: number
}

const EMPTY_SESSIONS: SessionWithThumbnail[] = []

export function LibraryModal({ isOpen, onClose, onCreateNew, onOpenSession }: LibraryModalProps) {
  const { isSignedIn } = useAuthState()
  const [searchQuery, setSearchQuery] = React.useState('')
  const [editingSessionId, setEditingSessionId] = React.useState<Id<'paintingSessions'> | null>(null)
  const [editingName, setEditingName] = React.useState('')
  const [deletingSessionId, setDeletingSessionId] = React.useState<Id<'paintingSessions'> | null>(null)
  const [recentlyDeleted, setRecentlyDeleted] = React.useState<{
    sessionId: Id<'paintingSessions'>
    name: string
  } | null>(null)
  const [isCreating, setIsCreating] = React.useState(false)
  const [isSavingEdit, setIsSavingEdit] = React.useState(false)
  const [busyDeleteId, setBusyDeleteId] = React.useState<Id<'paintingSessions'> | null>(null)
  const [isRestoring, setIsRestoring] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const undoTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const deleteConfirmTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  // Only subscribe to user sessions (which include base64 thumbnails) while the modal is open
  const sessionsQuery = useQuery(api.paintingSessions.getUserSessions, isOpen ? {} : 'skip')
  const isLoadingSessions = isOpen && sessionsQuery === undefined
  const sessions = sessionsQuery ?? EMPTY_SESSIONS

  const updateSessionName = useMutation(api.paintingSessions.updateSessionName)
  const deleteSession = useMutation(api.paintingSessions.deleteSession)
  const restoreSession = useMutation(api.paintingSessions.restoreSession)
  const createSession = useMutation(api.paintingSessions.createSession)

  const isBusy = isCreating || isSavingEdit || busyDeleteId !== null || isRestoring

  React.useEffect(
    () => () => {
      if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
      if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
    },
    [],
  )

  const handleClose = React.useCallback(() => {
    if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
    setActionError(null)
    setEditingSessionId(null)
    setEditingName('')
    setDeletingSessionId(null)
    onClose()
  }, [onClose])

  const filteredSessions = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((session: SessionWithThumbnail) => {
      const name = session.name || 'Untitled'
      return name.toLowerCase().includes(q)
    })
  }, [sessions, searchQuery])

  const handleOpenSession = (sessionId: Id<'paintingSessions'>) => {
    if (isBusy) return
    if (onOpenSession) {
      // Client-side switch — no full page reload
      onOpenSession(sessionId)
    } else {
      // Fallback: full page navigation
      window.location.href = `/?session=${sessionId}`
    }
    handleClose()
  }

  const handleStartEdit = (session: SessionWithThumbnail) => {
    setActionError(null)
    setEditingSessionId(session._id)
    setEditingName(session.name || 'Untitled')
  }

  const handleSaveEdit = async () => {
    if (!editingSessionId || !editingName.trim() || isSavingEdit) return
    setIsSavingEdit(true)
    setActionError(null)
    try {
      await updateSessionName({
        sessionId: editingSessionId,
        name: editingName.trim(),
      })
      setEditingSessionId(null)
      setEditingName('')
    } catch (err) {
      setActionError(getErrorMessage(err, 'Failed to rename painting.'))
    } finally {
      setIsSavingEdit(false)
    }
  }

  const handleCancelEdit = () => {
    setEditingSessionId(null)
    setEditingName('')
  }

  const handleDelete = async (sessionId: Id<'paintingSessions'>) => {
    if (busyDeleteId !== null) return
    if (deletingSessionId === sessionId) {
      // Confirm delete (soft delete server-side; undoable via the toast below)
      const session = sessions.find((s: SessionWithThumbnail) => s._id === sessionId)
      if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
      setBusyDeleteId(sessionId)
      setActionError(null)
      try {
        await deleteSession({ sessionId })
        setDeletingSessionId(null)
        if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
        setRecentlyDeleted({ sessionId, name: session?.name || 'Untitled' })
        undoTimeoutRef.current = setTimeout(() => setRecentlyDeleted(null), 8000)
      } catch (err) {
        setDeletingSessionId(null)
        setActionError(getErrorMessage(err, 'Failed to delete painting.'))
      } finally {
        setBusyDeleteId(null)
      }
    } else {
      // First click - set as pending delete
      setActionError(null)
      setDeletingSessionId(sessionId)
      if (deleteConfirmTimeoutRef.current) clearTimeout(deleteConfirmTimeoutRef.current)
      // Reset after 3 seconds
      deleteConfirmTimeoutRef.current = setTimeout(() => setDeletingSessionId(null), 3000)
    }
  }

  const handleUndoDelete = async () => {
    if (!recentlyDeleted || isRestoring) return
    if (undoTimeoutRef.current) clearTimeout(undoTimeoutRef.current)
    setIsRestoring(true)
    setActionError(null)
    try {
      await restoreSession({ sessionId: recentlyDeleted.sessionId })
      setRecentlyDeleted(null)
    } catch (err) {
      setActionError(getErrorMessage(err, 'Failed to restore painting.'))
    } finally {
      setIsRestoring(false)
    }
  }

  const handleCreateNew = async () => {
    if (isCreating) return
    // When running unauthenticated (e.g. VITE_AUTH_DISABLED=true), delegate to
    // onCreateNew so guest-key provisioning runs instead of failing createSession.
    if (!isSignedIn) {
      handleClose()
      onCreateNew()
      return
    }
    setIsCreating(true)
    setActionError(null)
    try {
      const newSessionId = await createSession({
        name: 'New Canvas',
        canvasWidth: 800,
        canvasHeight: 600,
        isPublic: false,
      })

      if (onOpenSession) {
        onOpenSession(newSessionId)
        handleClose()
      } else {
        window.location.href = `/?session=${newSessionId}`
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        console.error('[LibraryModal] Error creating session:', error)
      }
      setActionError(getErrorMessage(error, 'Failed to create a new canvas.'))
    } finally {
      setIsCreating(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      dismissible={!isBusy}
      titleId="library-modal-title"
      zIndexClassName="z-[100]"
      panelClassName="bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl w-full max-w-4xl max-h-[80vh] flex flex-col"
    >
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b border-white/20">
        <h2
          id="library-modal-title"
          className="text-lg font-semibold text-white flex items-center gap-2"
        >
          <ImageIcon className="w-5 h-5" aria-hidden="true" />
          My Library
        </h2>
        <button
          type="button"
          onClick={handleClose}
          disabled={isBusy}
          className="p-3 -m-2 hover:bg-white/20 rounded transition-colors disabled:opacity-50"
          aria-label="Close modal"
        >
          <X className="w-5 h-5 text-white/60" />
        </button>
      </div>

      {/* Search Bar */}
      <div className="p-4 border-b border-white/10">
        <div className="relative">
          <Search
            className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-white/40"
            aria-hidden="true"
          />
          <input
            type="text"
            placeholder="Search paintings..."
            aria-label="Search paintings"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-white/10 border border-white/20 rounded-lg text-white placeholder-white/60 focus:outline-none focus:border-white/40 transition-colors"
          />
        </div>
        {actionError && (
          <div
            role="alert"
            className="mt-3 px-3 py-2 bg-red-500/20 border border-red-500/40 rounded-lg text-xs text-red-300"
          >
            {actionError}
          </div>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4">
        {/* Create New Button */}
        <button
          type="button"
          onClick={handleCreateNew}
          disabled={isBusy}
          className="w-full mb-4 p-8 bg-white/5 hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed border-2 border-dashed border-white/20 hover:border-white/40 rounded-lg transition-all flex flex-col items-center justify-center gap-2 group"
        >
          {isCreating ? (
            <Loader2 className="w-8 h-8 text-white/80 animate-spin" />
          ) : (
            <Plus className="w-8 h-8 text-white/60 group-hover:text-white/80 transition-colors" />
          )}
          <span className="text-white/70 group-hover:text-white/90 transition-colors">
            {isCreating ? 'Creating Canvas…' : 'Create New Canvas'}
          </span>
        </button>

        {/* Sessions Grid */}
        {isLoadingSessions ? (
          <div className="flex flex-col items-center justify-center py-12 text-white/70 gap-2">
            <Loader2 className="w-6 h-6 animate-spin" />
            <span className="text-sm">Loading your paintings…</span>
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="text-center py-8 text-white/70">
            {searchQuery
              ? 'No paintings found matching your search.'
              : 'No paintings yet. Create your first one!'}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
            {filteredSessions.map((session: SessionWithThumbnail) => {
              const displayName = session.name || 'Untitled'
              const displayDate = new Date(
                session.lastModified ?? session._creationTime,
              ).toLocaleDateString()
              const isEditing = editingSessionId === session._id
              const isDeletingThis = busyDeleteId === session._id

              return (
                <div
                  key={session._id}
                  className="group relative bg-white/5 hover:bg-white/10 border border-white/10 hover:border-white/20 rounded-lg overflow-hidden transition-all"
                >
                  {/* Keyboard-accessible open button for thumbnail */}
                  <button
                    type="button"
                    onClick={() => handleOpenSession(session._id)}
                    disabled={isBusy}
                    aria-label={`Open ${displayName}`}
                    className="block w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400 disabled:opacity-50"
                  >
                    <div className="aspect-video bg-white/5 relative overflow-hidden">
                      {session.thumbnailUrl ? (
                        <img
                          src={session.thumbnailUrl}
                          alt={displayName}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center">
                          <ImageIcon className="w-12 h-12 text-white/20" aria-hidden="true" />
                        </div>
                      )}
                    </div>
                  </button>

                  {/* Info */}
                  <div className="p-3">
                    {isEditing ? (
                      <div className="flex items-center gap-3">
                        <input
                          type="text"
                          value={editingName}
                          disabled={isSavingEdit}
                          aria-label="Painting name"
                          onChange={(e) => setEditingName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void handleSaveEdit()
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              e.stopPropagation()
                              handleCancelEdit()
                            }
                          }}
                          className="flex-1 min-w-0 px-2 py-1 bg-white/10 border border-white/20 rounded text-sm text-white focus:outline-none focus:border-white/40"
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={handleSaveEdit}
                          disabled={isSavingEdit || !editingName.trim()}
                          className="p-3 -m-1.5 hover:bg-white/20 rounded text-green-400 disabled:opacity-50"
                          aria-label="Save name"
                        >
                          {isSavingEdit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '✓'}
                        </button>
                        <button
                          type="button"
                          onClick={handleCancelEdit}
                          disabled={isSavingEdit}
                          className="p-3 -m-1.5 hover:bg-white/20 rounded text-red-400 disabled:opacity-50"
                          aria-label="Cancel rename"
                        >
                          ✗
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleOpenSession(session._id)}
                        disabled={isBusy}
                        className="block w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 rounded"
                      >
                        <h3 className="font-medium text-white/80 truncate mb-1">{displayName}</h3>
                        <p className="text-xs text-white/70">{displayDate}</p>
                      </button>
                    )}
                  </div>

                  {/* Actions */}
                  {!isEditing && (
                    <div className="absolute top-2 left-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity flex gap-1">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleStartEdit(session)
                        }}
                        className="p-3.5 bg-black/60 backdrop-blur-sm hover:bg-black/80 rounded transition-colors disabled:opacity-50"
                        title="Rename"
                        aria-label={`Rename ${displayName}`}
                      >
                        <Edit2 className="w-3.5 h-3.5 text-white/70" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleDelete(session._id)
                        }}
                        className={`p-3.5 backdrop-blur-sm rounded transition-colors disabled:opacity-50 ${
                          deletingSessionId === session._id
                            ? 'bg-red-600/80 hover:bg-red-600'
                            : 'bg-black/60 hover:bg-black/80'
                        }`}
                        title={
                          deletingSessionId === session._id ? 'Click again to confirm' : 'Delete'
                        }
                        aria-label={
                          deletingSessionId === session._id
                            ? 'Click again to confirm delete'
                            : `Delete ${displayName}`
                        }
                      >
                        {isDeletingThis ? (
                          <Loader2 className="w-3.5 h-3.5 text-white/70 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5 text-white/70" />
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Footer note */}
      <div className="px-4 py-2 border-t border-white/10 text-xs text-white/70">
        Shows paintings you own.
      </div>

      {/* Undo-delete toast */}
      {recentlyDeleted && (
        <div
          role="status"
          aria-live="polite"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3 px-4 py-2 bg-black/90 border border-white/20 rounded-lg shadow-xl"
        >
          <span className="text-sm text-white/80">
            Deleted &quot;{recentlyDeleted.name}&quot;
          </span>
          <button
            type="button"
            onClick={handleUndoDelete}
            disabled={isRestoring}
            className="text-sm font-medium text-blue-400 hover:text-blue-300 transition-colors disabled:opacity-50"
          >
            {isRestoring ? 'Restoring…' : 'Undo'}
          </button>
        </div>
      )}
    </Modal>
  )
}
