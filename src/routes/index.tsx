import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * `/` was the whole application before its views became routes, so every bookmark, installed
 * shortcut and shared link still points here. It forwards permanently (301) to Watch (the view
 * `/` always opened on), carrying the query and fragment untouched so crawlers index `/watch`
 * rather than `/` as the canonical copy, and replaces the history entry so Back does not return
 * to a page that only redirects.
 *
 * Runs on the server too so direct visits get an immediate HTTP redirect instead of downloading
 * the full app bundle just to navigate away.
 */
export const Route = createFileRoute('/')({
  beforeLoad: ({ location }) => {
    throw redirect({
      hash: location.hash || undefined,
      replace: true,
      search: location.search,
      statusCode: 301,
      to: '/watch',
    })
  },
})
