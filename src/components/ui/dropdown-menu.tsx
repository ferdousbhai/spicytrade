import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'

import { cn } from '#/lib/utils.ts'

type DropdownMenuContextValue = {
  open: boolean
  setOpen: (next: boolean) => void
}

const DropdownMenuContext = createContext<DropdownMenuContextValue | null>(null)

function DropdownMenu({
  children,
  onOpenChange,
}: {
  children: ReactNode
  onOpenChange?: (open: boolean) => void
}) {
  const [open, setOpenState] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  const setOpen = (next: boolean) => {
    setOpenState(next)
    onOpenChange?.(next)
  }

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenState(false)
        onOpenChange?.(false)
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && rootRef.current?.contains(target)) return
      setOpenState(false)
      onOpenChange?.(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [onOpenChange, open])

  return (
    <DropdownMenuContext.Provider value={{ open, setOpen }}>
      <div className="relative inline-flex" data-slot="dropdown-menu" ref={rootRef}>
        {children}
      </div>
    </DropdownMenuContext.Provider>
  )
}

function DropdownMenuTrigger({ onClick, ...props }: ComponentProps<'button'>) {
  const context = useContext(DropdownMenuContext)
  return (
    <button
      aria-expanded={context?.open ?? false}
      aria-haspopup="menu"
      data-slot="dropdown-menu-trigger"
      onClick={(event) => {
        context?.setOpen(!context.open)
        onClick?.(event)
      }}
      type="button"
      {...props}
    />
  )
}

function DropdownMenuContent({ className, ...props }: ComponentProps<'div'>) {
  const context = useContext(DropdownMenuContext)
  if (!context?.open) return null
  return (
    <div
      className={cn(
        'ui-popover-enter absolute right-0 top-full z-50 mt-1.5 min-w-40 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-none',
        className,
      )}
      data-slot="dropdown-menu-content"
      role="menu"
      {...props}
    />
  )
}

function DropdownMenuGroup(props: ComponentProps<'div'>) {
  return <div data-slot="dropdown-menu-group" role="group" {...props} />
}

function DropdownMenuLabel({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('px-2 py-1.5 text-xs text-muted-foreground', className)}
      data-slot="dropdown-menu-label"
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  closeOnClick = true,
  onClick,
  ...props
}: ComponentProps<'button'> & { closeOnClick?: boolean }) {
  const context = useContext(DropdownMenuContext)
  return (
    <button
      className={cn(
        'relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-hidden select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
      data-slot="dropdown-menu-item"
      onClick={(event) => {
        onClick?.(event)
        if (closeOnClick) context?.setOpen(false)
      }}
      role="menuitem"
      type="button"
      {...props}
    />
  )
}

function DropdownMenuSeparator({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('-mx-1 my-1 h-px bg-border', className)}
      data-slot="dropdown-menu-separator"
      role="separator"
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
}
