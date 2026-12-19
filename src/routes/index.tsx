import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * `/` forwards permanently (301) to `/dd`, the living DD hub (active theses, trigger radar,
 * and track record), carrying query and fragment untouched so crawlers index `/dd` as the
 * canonical front door and replacing history so Back does not return to a redirect.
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
      to: '/dd',
    })
  },
})
