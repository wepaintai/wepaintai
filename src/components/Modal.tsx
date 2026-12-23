import React, { useEffect, useRef } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

const openModalStack: HTMLElement[] = []

function isElementVisible(el: HTMLElement, root: HTMLElement): boolean {
  if (el.closest('[hidden], [aria-hidden="true"]') !== null) {
    return false
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let current: HTMLElement | null = el
    while (current && current !== root) {
      const style = window.getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false
      }
      current = current.parentElement
    }
  }
  return true
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isElementVisible(el, container),
  )
}

export interface ModalProps {
  isOpen: boolean
  onClose: () => void
  /** When false, neither backdrop clicks nor Escape will close the dialog. */
  dismissible?: boolean
  /** Element id of the dialog's visible heading (`aria-labelledby`). */
  titleId?: string
  /** Fallback accessible name when no `titleId` heading is used. */
  ariaLabel?: string
  /** Z-index + positioning wrapper classes. */
  zIndexClassName?: string
  /** Classes applied to the centered container (padding/scrolling). */
  containerClassName?: string
  /** Classes applied to the backdrop element. */
  backdropClassName?: string
  /** Classes applied to the dialog panel itself. */
  panelClassName?: string
  children: React.ReactNode
}

/**
 * Shared accessible modal dialog with `role="dialog"`, `aria-modal="true"`,
 * focus trapping, focus restoration on close, and Escape / backdrop dismissal
 * gated by `dismissible`.
 */
export function Modal({
  isOpen,
  onClose,
  dismissible = true,
  titleId,
  ariaLabel,
  zIndexClassName = 'z-[100]',
  containerClassName = 'flex items-center justify-center p-4 overflow-y-auto',
  backdropClassName = 'bg-black/50 backdrop-blur-sm',
  panelClassName = '',
  children,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  const dismissibleRef = useRef(dismissible)

  useEffect(() => {
    onCloseRef.current = onClose
    dismissibleRef.current = dismissible
  }, [onClose, dismissible])

  // Focus management: focus first focusable element (or dialog) on open,
  // and restore focus to the triggering element when the modal closes.
  useEffect(() => {
    if (!isOpen) return

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current

    if (dialog && !dialog.contains(document.activeElement)) {
      const focusables = getFocusableElements(dialog)
      if (focusables.length > 0) {
        focusables[0].focus()
      } else {
        dialog.focus()
      }
    }

    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [isOpen])

  // Keyboard handling: Escape to close (when dismissible) & Tab focus trap.
  // Track open modals in a stack so nested dialogs only respond when topmost.
  useEffect(() => {
    if (!isOpen) return
    const dialog = dialogRef.current
    if (!dialog) return

    openModalStack.push(dialog)

    const handleKeyDown = (event: KeyboardEvent) => {
      if (openModalStack[openModalStack.length - 1] !== dialog) return

      if (event.key === 'Escape') {
        if (event.defaultPrevented) return
        if (dismissibleRef.current) {
          event.preventDefault()
          onCloseRef.current()
        }
        return
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(dialog)
        if (focusables.length === 0) {
          event.preventDefault()
          dialog.focus()
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement

        if (event.shiftKey) {
          if (active === first || active === dialog || !dialog.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      const idx = openModalStack.lastIndexOf(dialog)
      if (idx !== -1) openModalStack.splice(idx, 1)
    }
  }, [isOpen])

  if (!isOpen) return null

  return (
    <div className={`fixed inset-0 ${zIndexClassName} ${containerClassName}`}>
      <div
        className={`fixed inset-0 ${backdropClassName}`}
        aria-hidden="true"
        onClick={() => {
          if (dismissible) onClose()
        }}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-label={titleId ? undefined : ariaLabel}
        tabIndex={-1}
        className={`relative my-auto outline-none ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  )
}
