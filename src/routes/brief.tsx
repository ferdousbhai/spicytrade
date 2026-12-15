import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * The DD view previously lived at `/brief`, so bookmarks, links, and search results still point
 * here. Forward permanently (301) to `/dd`, preserving query and fragment without leaving a
 * redirect hop in browser history.
 */
export const Route = createFileRoute('/brief')({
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
