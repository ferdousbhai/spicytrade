import { type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'

const BUTTON_BASE =
  "inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-semibold whitespace-nowrap transition-[color,background-color,border-color,box-shadow,translate] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"

const BUTTON_VARIANTS = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/80',
  inverted: 'bg-foreground text-background hover:bg-foreground/90',
  outline:
    'border-border bg-background hover:bg-muted hover:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50',
  ghost: 'hover:bg-muted hover:text-foreground dark:hover:bg-muted/50',
  link: 'text-primary underline-offset-4 hover:underline',
} as const

const BUTTON_SIZES = {
  default: 'h-8 gap-1.5 px-3',
  sm: 'h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-sm [&_svg:not([class*="size-"])]:size-3.5',
  'icon-sm': 'size-7 rounded-[min(var(--radius-md),12px)]',
  auth: 'h-14 gap-2 px-5 text-sm',
} as const

type ButtonProps = ComponentProps<'button'> & {
  size?: keyof typeof BUTTON_SIZES
  variant?: keyof typeof BUTTON_VARIANTS
}

function Button({
  className,
  size = 'default',
  type = 'button',
  variant = 'default',
  ...props
}: ButtonProps) {
  return (
    <button
      className={cn(BUTTON_BASE, BUTTON_VARIANTS[variant], BUTTON_SIZES[size], className)}
      data-slot="button"
      type={type}
      {...props}
    />
  )
}

export { Button }
