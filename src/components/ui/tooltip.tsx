import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'

import { cn } from '#/lib/utils.ts'

type TooltipChangeReason = 'escape' | 'outside-press' | 'trigger-focus' | 'trigger-hover'

type TooltipContextValue = {
  contentId: string
  open: boolean
  setOpen: (next: boolean, reason: TooltipChangeReason) => void
}

const TooltipContext = createContext<TooltipContextValue | null>(null)

function Tooltip({
  children,
  onOpenChange,
  open: controlledOpen,
}: {
  children: ReactNode
  onOpenChange?: (open: boolean, details: { reason: TooltipChangeReason }) => void
  open?: boolean
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const contentId = useId()
  const rootRef = useRef<HTMLSpanElement>(null)

  const setOpen = (next: boolean, reason: TooltipChangeReason) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next, { reason })
  }

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (controlledOpen === undefined) setUncontrolledOpen(false)
        onOpenChange?.(false, { reason: 'escape' })
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && rootRef.current?.contains(target)) return
      if (controlledOpen === undefined) setUncontrolledOpen(false)
      onOpenChange?.(false, { reason: 'outside-press' })
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [controlledOpen, onOpenChange, open])

  return (
    <TooltipContext.Provider value={{ contentId, open, setOpen }}>
      <span className="relative inline-flex items-center" data-slot="tooltip" ref={rootRef}>
        {children}
      </span>
    </TooltipContext.Provider>
  )
}

function TooltipTrigger({
  onBlur,
  onFocus,
  onMouseEnter,
  onMouseLeave,
  ...props
}: ComponentProps<'button'>) {
  const context = useContext(TooltipContext)
  return (
    <button
      aria-describedby={context?.open ? context.contentId : undefined}
      data-slot="tooltip-trigger"
      onBlur={(event) => {
        context?.setOpen(false, 'trigger-focus')
        onBlur?.(event)
      }}
      onFocus={(event) => {
        context?.setOpen(true, 'trigger-focus')
        onFocus?.(event)
      }}
      onMouseEnter={(event) => {
        context?.setOpen(true, 'trigger-hover')
        onMouseEnter?.(event)
      }}
      onMouseLeave={(event) => {
        context?.setOpen(false, 'trigger-hover')
        onMouseLeave?.(event)
      }}
      {...props}
    />
  )
}

function TooltipContent({
  children,
  className,
  side = 'top',
  ...props
}: ComponentProps<'div'> & { side?: 'bottom' | 'top' }) {
  const context = useContext(TooltipContext)
  if (!context?.open) return null
  return (
    <div
      className={cn(
        'ui-popover-enter absolute left-1/2 z-50 w-max max-w-xs -translate-x-1/2 rounded-md bg-foreground px-3 py-1.5 text-xs text-background shadow-md',
        side === 'bottom' ? 'top-full mt-2' : 'bottom-full mb-2',
        className,
      )}
      data-slot="tooltip-content"
      id={context.contentId}
      role="tooltip"
      {...props}
    >
      {children}
    </div>
  )
}

export { Tooltip, TooltipContent, TooltipTrigger }
