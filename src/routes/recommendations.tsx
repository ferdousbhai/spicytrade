import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * The Brief view answered at `/recommendations` until most days stopped carrying one, so
 * bookmarks, shared links and search results still point here. It forwards to `/brief` the way
 * `/` forwards to Watch (see `index.tsx`), on the server for direct visits and replacing the
 * history entry in the browser.
 */
export const Route = createFileRoute('/recommendations')({
  beforeLoad: ({ location }) => {
    throw redirect({
      hash: location.hash || undefined,
      replace: true,
      search: location.search,
      to: '/brief',
    })
  },
})
