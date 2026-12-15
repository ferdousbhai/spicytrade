import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

import { cn } from '#/lib/utils.ts'

type DrawerContextValue = {
  close: () => void
  open: boolean
  showSwipeHandle: boolean
  titleId: string
}

const DrawerContext = createContext<DrawerContextValue | null>(null)

function useDrawer(): DrawerContextValue {
  const context = useContext(DrawerContext)
  if (!context) throw new Error('useDrawer must be used within a Drawer.')
  return context
}

/** Downward drag threshold (px) that dismisses the mobile focus sheet. */
const SWIPE_CLOSE_THRESHOLD_PX = 80

function Drawer({
  children,
  onOpenChange,
  open,
  showSwipeHandle = false,
}: {
  children?: ReactNode
  onOpenChange: (open: boolean) => void
  open: boolean
  showSwipeHandle?: boolean
}) {
  const titleId = useId()

  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onOpenChange(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onOpenChange, open])

  return (
    <DrawerContext.Provider value={{ close: () => onOpenChange(false), open, showSwipeHandle, titleId }}>
      {children}
    </DrawerContext.Provider>
  )
}

function DrawerClose({ onClick, ...props }: ComponentProps<'button'>) {
  const { close } = useDrawer()
  return (
    <button
      data-slot="drawer-close"
      onClick={(event) => {
        close()
        onClick?.(event)
      }}
      type="button"
      {...props}
    />
  )
}

function DrawerContent({ children, className, ...props }: ComponentProps<'div'>) {
  const { close, open, showSwipeHandle, titleId } = useDrawer()
  const dragStartY = useRef<number | null>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  if (!open) return null

  // Portal to `document.body` so `position: fixed` always anchors to the visual viewport and stacks
  // above `.top-bar` / `.bottom-nav`, never trapped inside an ancestor transform or stacking context.
  const portal = (
    <div className="fixed inset-0 z-50" data-slot="drawer-portal">
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-black/50 backdrop-blur-xs"
        data-slot="drawer-overlay"
        onClick={close}
      />
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className={cn(
          'ui-drawer-enter fixed inset-x-0 bottom-0 z-50 flex max-h-[calc(100dvh-4.5rem)] flex-col rounded-t-xl border-t bg-popover text-sm text-popover-foreground outline-none',
          className,
        )}
        data-slot="drawer-popup"
        onTouchEnd={(event) => {
          const start = dragStartY.current
          dragStartY.current = null
          const end = event.changedTouches[0]?.clientY
          if (start !== null && end !== undefined && end - start >= SWIPE_CLOSE_THRESHOLD_PX) close()
          if (popupRef.current) popupRef.current.style.transform = ''
        }}
        onTouchMove={(event) => {
          const start = dragStartY.current
          const current = event.touches[0]?.clientY
          if (start === null || current === undefined || !popupRef.current) return
          const delta = Math.max(0, current - start)
          popupRef.current.style.transform = delta ? `translateY(${delta}px)` : ''
        }}
        onTouchStart={(event) => {
          const scrollArea = popupRef.current?.querySelector<HTMLElement>('.focus-sheet-scroll')
          if (scrollArea && scrollArea.scrollTop > 0) {
            dragStartY.current = null
            return
          }
          dragStartY.current = event.touches[0]?.clientY ?? null
        }}
        ref={popupRef}
        role="dialog"
        {...props}
      >
        {showSwipeHandle && (
          <div aria-hidden="true" className="flex h-3 w-full shrink-0 items-end justify-center" data-slot="drawer-swipe-handle">
            <span className="block h-1 w-24 rounded-full bg-muted" />
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-contain rounded-[inherit]" data-slot="drawer-content">
          {children}
        </div>
      </div>
    </div>
  )

  const body = globalThis.document?.body
  return body ? createPortal(portal, body) : portal
}

function DrawerTitle({ className, ...props }: ComponentProps<'h2'>) {
  const { titleId } = useDrawer()
  return (
    <h2
      className={cn('font-heading text-base font-medium text-foreground', className)}
      data-slot="drawer-title"
      id={titleId}
      {...props}
    />
  )
}

export { Drawer, DrawerClose, DrawerContent, DrawerTitle }
