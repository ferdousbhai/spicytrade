import { createContext, useContext, useState, type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'

type AvatarContextValue = {
  imageLoaded: boolean
  setImageLoaded: (loaded: boolean) => void
}

const AvatarContext = createContext<AvatarContextValue | null>(null)

function Avatar({ className, children, ...props }: ComponentProps<'span'>) {
  const [imageLoaded, setImageLoaded] = useState(false)
  return (
    <AvatarContext.Provider value={{ imageLoaded, setImageLoaded }}>
      <span
        className={cn(
          'group/avatar relative flex size-8 shrink-0 rounded-full select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten',
          className,
        )}
        data-slot="avatar"
        {...props}
      >
        {children}
      </span>
    </AvatarContext.Provider>
  )
}

function AvatarImage({ className, onError, onLoad, ...props }: ComponentProps<'img'>) {
  const context = useContext(AvatarContext)
  const [failed, setFailed] = useState(false)
  if (failed) return null
  return (
    <img
      className={cn('aspect-square size-full rounded-full object-cover', className)}
      data-slot="avatar-image"
      onError={(event) => {
        setFailed(true)
        context?.setImageLoaded(false)
        onError?.(event)
      }}
      onLoad={(event) => {
        context?.setImageLoaded(true)
        onLoad?.(event)
      }}
      {...props}
    />
  )
}

function AvatarFallback({ className, ...props }: ComponentProps<'span'>) {
  const context = useContext(AvatarContext)
  if (context?.imageLoaded) return null
  return (
    <span
      className={cn(
        'flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground',
        className,
      )}
      data-slot="avatar-fallback"
      {...props}
    />
  )
}

export { Avatar, AvatarFallback, AvatarImage }
