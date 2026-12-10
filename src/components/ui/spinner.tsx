import { type ComponentProps } from 'react'

import { cn } from '#/lib/utils.ts'
import { CircleNotch } from '../icons'

function Spinner({ className, ...props }: ComponentProps<'svg'>) {
  return (
    <CircleNotch
      aria-label="Loading"
      className={cn('size-4 animate-spin', className)}
      data-slot="spinner"
      role="status"
      {...props}
    />
  )
}

export { Spinner }
