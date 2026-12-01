import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * The Brief view answered at `/recommendations` until most days stopped carrying one, so
 * bookmarks, shared links and search results still point here. It forwards to `/brief` the way
 * `/` forwards to Watch (see `index.tsx`): client-side, replacing the history entry.
 */
export const Route = createFileRoute('/recommendations')({
  ssr: false,
  beforeLoad: ({ location }) => {
    throw redirect({
      hash: location.hash || undefined,
      replace: true,
      search: location.search,
      to: '/brief',
    })
  },
})
