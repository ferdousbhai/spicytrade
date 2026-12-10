import { type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'

function Progress({
  children,
  className,
  value,
  ...props
}: ComponentProps<'div'> & { value: number | null }) {
  const percent = value === null ? 0 : Math.min(100, Math.max(0, value))
  return (
    <div
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={value === null ? undefined : percent}
      className={cn('flex flex-wrap gap-3', className)}
      data-slot="progress"
      role="progressbar"
      {...props}
    >
      {children}
      <div
        className="relative flex h-1 w-full items-center overflow-x-hidden rounded-full bg-muted"
        data-slot="progress-track"
      >
        <div
          className="h-full bg-primary transition-all"
          data-slot="progress-indicator"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

export { Progress }
