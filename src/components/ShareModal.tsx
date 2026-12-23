import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { X, Copy, Check, Globe, Lock, Link2, RefreshCw, ShieldOff, Eye, Pencil } from 'lucide-react'
import { useQuery, useMutation } from 'convex/react'
import { api } from '../../convex/_generated/api'
import { Id } from '../../convex/_generated/dataModel'
import { getGuestKey, getEditKey, subscribeEditKeys } from '../utils/guestKey'
import { GoogleSignInButton, buildSafeCallbackURL } from './GoogleSignInButton'
import { resolveSessionCapabilities } from '../utils/sessionCapabilities'
import { getErrorMessage } from '../utils/errorMessage'
import { Modal } from './Modal'

interface ShareModalProps {
  isOpen: boolean
  onClose: () => void
  sessionId: Id<'paintingSessions'>
}

export function ShareModal({ isOpen, onClose, sessionId }: ShareModalProps) {
  const localGuestKey = getGuestKey(sessionId)
  const localEditKey = useSyncExternalStore(
    subscribeEditKeys,
    () => getEditKey(sessionId),
    () => null,
  )
  const sessionResult = useQuery(api.paintingSessions.getSession, {
    sessionId,
    guestKey: localGuestKey || undefined,
    editKey: localEditKey || undefined,
  })
  const session = sessionResult?.status === 'ok' ? sessionResult.session : null
  const currentUser = useQuery(api.auth.getCurrentUser)
  const { isOwner, canEdit, legacyBackend } = resolveSessionCapabilities(sessionResult, {
    currentUserId: currentUser?._id ?? null,
    hasGuestKey: !!localGuestKey,
  })

  // Edit links need an AUD-005 backend; an old backend has no such function
  const ownerEditKey = useQuery(
    api.paintingSessions.getSessionEditKey,
    isOpen && isOwner && !legacyBackend ? { sessionId, guestKey: localGuestKey || undefined } : 'skip',
  )

  const setVisibility = useMutation(api.paintingSessions.setSessionVisibility)
  const enableEditLink = useMutation(api.paintingSessions.enableEditLink)
  const rotateEditLink = useMutation(api.paintingSessions.rotateEditLink)
  const revokeEditLink = useMutation(api.paintingSessions.revokeEditLink)

  const [copiedView, setCopiedView] = useState(false)
  const [copiedEdit, setCopiedEdit] = useState(false)
  const [visibilityError, setVisibilityError] = useState<string | null>(null)
  const [editLinkBusy, setEditLinkBusy] = useState<'enable' | 'rotate' | 'revoke' | null>(null)
  const [confirmAction, setConfirmAction] = useState<'rotate' | 'revoke' | null>(null)
  const [editLinkNotice, setEditLinkNotice] = useState<string | null>(null)
  const [editLinkError, setEditLinkError] = useState<string | null>(null)
  const viewLinkInputRef = useRef<HTMLInputElement>(null)
  const editLinkInputRef = useRef<HTMLInputElement>(null)
  const viewCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (viewCopyTimerRef.current) clearTimeout(viewCopyTimerRef.current)
      if (editCopyTimerRef.current) clearTimeout(editCopyTimerRef.current)
    }
  }, [])

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const viewUrl = `${origin}?session=${sessionId}`
  const editUrl = ownerEditKey ? `${origin}?session=${sessionId}#edit=${ownerEditKey}` : null
  const isPublic = !!session?.isPublic

  const copyText = async (
    text: string,
    setFlag: (val: boolean) => void,
    timerRef: React.RefObject<ReturnType<typeof setTimeout> | null>,
    inputRef: React.RefObject<HTMLInputElement | null>,
  ) => {
    try {
      await navigator.clipboard.writeText(text)
      setFlag(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setFlag(false)
      }, 2000)
    } catch {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }

  const handleEnableEditLink = async () => {
    setEditLinkBusy('enable')
    setConfirmAction(null)
    setEditLinkError(null)
    setEditLinkNotice(null)
    try {
      await enableEditLink({ sessionId, guestKey: localGuestKey || undefined })
      setEditLinkNotice('Collaborate link created.')
    } catch (err) {
      setEditLinkError(getErrorMessage(err, 'Could not create collaborate link.'))
    } finally {
      setEditLinkBusy(null)
    }
  }

  const handleRotateEditLink = async () => {
    setEditLinkBusy('rotate')
    setConfirmAction(null)
    setEditLinkError(null)
    setEditLinkNotice(null)
    try {
      await rotateEditLink({ sessionId, guestKey: localGuestKey || undefined })
      setCopiedEdit(false)
      setEditLinkNotice('New link generated — the previous link no longer works.')
    } catch (err) {
      setEditLinkError(getErrorMessage(err, 'Could not rotate collaborate link.'))
    } finally {
      setEditLinkBusy(null)
    }
  }

  const handleRevokeEditLink = async () => {
    setEditLinkBusy('revoke')
    setConfirmAction(null)
    setEditLinkError(null)
    setEditLinkNotice(null)
    try {
      await revokeEditLink({ sessionId, guestKey: localGuestKey || undefined })
      setCopiedEdit(false)
      setEditLinkNotice('Collaborate link revoked.')
    } catch (err) {
      setEditLinkError(getErrorMessage(err, 'Could not revoke collaborate link.'))
    } finally {
      setEditLinkBusy(null)
    }
  }

  const safeCallbackURL = buildSafeCallbackURL(
    typeof window !== 'undefined' ? window.location.href : '/',
  )

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      dismissible={editLinkBusy === null}
      titleId="share-modal-title"
      zIndexClassName="z-[110]"
      panelClassName="bg-black/90 border border-white/20 rounded-lg shadow-xl w-full max-w-md max-h-[90vh] flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between p-3 border-b border-white/20 shrink-0">
        <h3
          id="share-modal-title"
          className="text-white text-sm font-semibold flex items-center gap-2"
        >
          {isPublic ? <Globe className="w-4 h-4" aria-hidden="true" /> : <Lock className="w-4 h-4" aria-hidden="true" />}
          Share
          {!isOwner && session && (
            <span className="inline-flex items-center gap-1 rounded bg-white/10 px-1.5 py-0.5 text-[11px] font-normal text-white/80">
              {canEdit ? <Pencil className="w-3 h-3" aria-hidden="true" /> : <Eye className="w-3 h-3" aria-hidden="true" />}
              {canEdit ? 'Can edit' : 'View only'}
            </span>
          )}
        </h3>
        <button
          type="button"
          onClick={onClose}
          disabled={editLinkBusy !== null}
          className="p-3 -m-2 hover:bg-white/20 rounded disabled:opacity-50"
          aria-label="Close share dialog"
        >
          <X className="w-4 h-4 text-white/70" />
        </button>
      </div>

      <div className="p-4 space-y-5 overflow-y-auto">
        {/* Section 1: Public view-only access */}
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium text-white/90 flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5 text-white/70" aria-hidden="true" />
                Public view-only access
              </div>
              <div className="text-xs text-white/60">
                Anyone with the view link can watch this painting, without editing it
              </div>
            </div>
            <label className="inline-flex items-center gap-2 cursor-pointer min-h-10 shrink-0">
              <span className={`text-xs flex items-center gap-1 ${isPublic ? 'text-green-400' : 'text-white/70'}`}>
                {isPublic ? <Globe className="w-3 h-3" aria-hidden="true" /> : <Lock className="w-3 h-3" aria-hidden="true" />}
                {isPublic ? 'Public' : 'Private'}
              </span>
              <input
                type="checkbox"
                className="sr-only peer"
                aria-label="Public view-only access"
                checked={isPublic}
                disabled={!isOwner}
                onChange={async (e) => {
                  setVisibilityError(null)
                  try {
                    await setVisibility({
                      sessionId,
                      isPublic: e.target.checked,
                      guestKey: localGuestKey || undefined,
                    })
                  } catch (err) {
                    setVisibilityError(getErrorMessage(err, 'Could not update visibility.'))
                  }
                }}
              />
              <span
                className={`w-10 h-5 rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-blue-400 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-black ${
                  isPublic ? 'bg-green-500' : 'bg-white/30'
                } ${!isOwner ? 'opacity-50' : ''}`}
              ></span>
            </label>
          </div>

          {visibilityError && (
            <div role="alert" className="text-xs text-red-400">
              {visibilityError}
            </div>
          )}

          <div>
            <label htmlFor="share-view-link" className="text-xs text-white/70">
              View-only link
            </label>
            <div className="mt-1 flex items-center gap-2">
              <input
                id="share-view-link"
                ref={viewLinkInputRef}
                readOnly
                value={viewUrl}
                onFocus={(e) => e.target.select()}
                className="flex-1 bg-white/10 border border-white/20 rounded px-2 py-1 text-sm text-white"
                aria-label="View-only link"
              />
              <button
                type="button"
                className="px-2 py-1 bg-white/10 hover:bg-white/20 border border-white/20 rounded text-sm text-white flex items-center gap-1"
                onClick={() => copyText(viewUrl, setCopiedView, viewCopyTimerRef, viewLinkInputRef)}
              >
                {copiedView ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-green-400" /> Copied
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" /> Copy
                  </>
                )}
              </button>
            </div>
            {copiedView && !isPublic && (
              <div className="mt-2 text-xs text-yellow-300/80">
                This painting is private — recipients won&apos;t be able to view it until you turn on Public view-only access.
              </div>
            )}
          </div>
        </div>

        {/* Section 2: Collaborate (edit) link — owner only */}
        <div className="border-t border-white/10 pt-4 space-y-3">
          <div>
            <div className="text-sm font-medium text-white/90 flex items-center gap-1.5">
              <Link2 className="w-3.5 h-3.5 text-blue-400" aria-hidden="true" />
              Collaborate (edit) link
            </div>
            <div className="text-xs text-white/60 mt-0.5">
              {isOwner
                ? 'Share a secret link so collaborators can draw and edit layers. Owner controls stay private.'
                : 'Only the session owner can change sharing or manage collaborate links.'}
            </div>
          </div>

          {isOwner && !legacyBackend && (
            <>
              {ownerEditKey === undefined ? (
                <div className="text-xs text-white/60">Loading collaborate link…</div>
              ) : editUrl ? (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <input
                      ref={editLinkInputRef}
                      readOnly
                      value={editUrl}
                      onFocus={(e) => e.target.select()}
                      className="ph-no-capture flex-1 bg-white/10 border border-blue-400/30 rounded px-2 py-1 text-sm text-white font-mono"
                      aria-label="Collaborate edit link"
                    />
                    <button
                      type="button"
                      className="px-2 py-1 bg-blue-500/20 hover:bg-blue-500/30 border border-blue-400/40 rounded text-sm text-white flex items-center gap-1"
                      onClick={() => copyText(editUrl, setCopiedEdit, editCopyTimerRef, editLinkInputRef)}
                    >
                      {copiedEdit ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-green-400" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" /> Copy
                        </>
                      )}
                    </button>
                  </div>

                  {confirmAction ? (
                    <div className="rounded border border-amber-400/40 bg-amber-500/10 p-2.5 space-y-2">
                      <p className="text-xs text-amber-200">
                        {confirmAction === 'rotate'
                          ? 'Generate a new collaborate link? Anyone using the current link will immediately lose edit access.'
                          : 'Revoke collaborate link? All current collaborators using this link will immediately lose edit access.'}
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={editLinkBusy !== null}
                          onClick={confirmAction === 'rotate' ? handleRotateEditLink : handleRevokeEditLink}
                          className={`px-2.5 py-1 rounded text-xs font-medium text-white disabled:opacity-50 ${
                            confirmAction === 'rotate'
                              ? 'bg-amber-600 hover:bg-amber-700'
                              : 'bg-red-600 hover:bg-red-700'
                          }`}
                        >
                          {confirmAction === 'rotate' ? 'Confirm rotate' : 'Confirm revoke'}
                        </button>
                        <button
                          type="button"
                          disabled={editLinkBusy !== null}
                          onClick={() => setConfirmAction(null)}
                          className="px-2.5 py-1 bg-white/10 hover:bg-white/20 border border-white/20 rounded text-xs text-white disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={editLinkBusy !== null}
                        onClick={() => setConfirmAction('rotate')}
                        className="px-2.5 py-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-50 border border-white/20 rounded text-xs text-white flex items-center gap-1.5"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${editLinkBusy === 'rotate' ? 'animate-spin' : ''}`} />
                        {editLinkBusy === 'rotate' ? 'Rotating…' : 'Rotate link'}
                      </button>
                      <button
                        type="button"
                        disabled={editLinkBusy !== null}
                        onClick={() => setConfirmAction('revoke')}
                        className="px-2.5 py-1.5 bg-red-500/10 hover:bg-red-500/20 disabled:opacity-50 border border-red-400/30 rounded text-xs text-red-300 flex items-center gap-1.5"
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        {editLinkBusy === 'revoke' ? 'Revoking…' : 'Revoke access'}
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  disabled={editLinkBusy !== null}
                  onClick={handleEnableEditLink}
                  className="w-full px-3 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded text-sm font-medium text-white flex items-center justify-center gap-2"
                >
                  <Link2 className="w-4 h-4" />
                  {editLinkBusy === 'enable' ? 'Creating collaborate link…' : 'Create collaborate link'}
                </button>
              )}

              {editLinkNotice && (
                <div className="text-xs text-green-400/90" role="status">
                  {editLinkNotice}
                </div>
              )}
              {editLinkError && (
                <div className="text-xs text-red-400" role="alert">
                  {editLinkError}
                </div>
              )}
            </>
          )}
        </div>

        {currentUser === null && !!localGuestKey && isOwner && (
          <div className="border-t border-white/10 pt-4">
            <div className="text-sm text-white/80">Keep this painting</div>
            <div className="text-xs text-white/70 mt-1 mb-3">
              Right now it&apos;s only saved on this device. Sign in to keep it on
              all your devices.
            </div>
            <GoogleSignInButton callbackURL={safeCallbackURL} />
          </div>
        )}
      </div>
    </Modal>
  )
}
