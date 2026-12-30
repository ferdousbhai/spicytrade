import { type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'

const ALERT_BASE = 'relative grid w-full gap-0.5 rounded-lg border px-2.5 py-2 text-left text-sm'

const ALERT_VARIANTS = {
  default: 'bg-card text-card-foreground',
  destructive: 'bg-card text-destructive *:data-[slot=alert-description]:text-destructive/90',
} as const

function Alert({
  className,
  variant = 'default',
  ...props
}: ComponentProps<'div'> & { variant?: keyof typeof ALERT_VARIANTS }) {
  return (
    <div
      className={cn(ALERT_BASE, ALERT_VARIANTS[variant], className)}
      data-slot="alert"
      role="alert"
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('font-medium [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground', className)}
      data-slot="alert-title"
      {...props}
    />
  )
}

function AlertDescription({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'min-w-0 text-sm text-balance text-muted-foreground md:text-pretty [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4',
        className,
      )}
      data-slot="alert-description"
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription }
