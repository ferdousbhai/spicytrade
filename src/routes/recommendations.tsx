import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * The DD view answered at `/recommendations` and `/brief` before moving to `/dd`, so bookmarks,
 * shared links and search results still point here. Forward permanently (301) to `/dd` the way
 * `/` forwards to Watch (see `index.tsx`), replacing the history entry in the browser.
 */
export const Route = createFileRoute('/recommendations')({
  beforeLoad: ({ location }) => {
    throw redirect({
      hash: location.hash || undefined,
      replace: true,
      search: location.search,
      statusCode: 301,
      to: '/dd',
    })
  },
})
