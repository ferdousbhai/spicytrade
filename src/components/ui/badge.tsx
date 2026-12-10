import { type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'

const BADGE_BASE =
  'inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-4xl border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap'

const BADGE_VARIANTS = {
  default: 'bg-primary text-primary-foreground',
  outline: 'border-border text-foreground',
} as const

function Badge({
  className,
  variant = 'default',
  ...props
}: ComponentProps<'span'> & { variant?: keyof typeof BADGE_VARIANTS }) {
  return (
    <span
      className={cn(BADGE_BASE, BADGE_VARIANTS[variant], className)}
      data-slot="badge"
      data-variant={variant}
      {...props}
    />
  )
}

export { Badge }
