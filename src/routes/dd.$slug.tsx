import { createFileRoute, notFound } from '@tanstack/react-router'

import { thesisPageHead } from '../components/public-page-head'
import { ThesisPage } from '../components/thesis-page'
import { thesisSlugFromPageAddress } from '../domain/public-page'
import { loadThesisPage } from '../server/public-page-fns'

/**
 * Permanent server-rendered dossier for one durable DD thesis (`/dd/$slug`). Sits outside the
 * `_app` shell so crawlers, link previews, and no-JS readers receive the full thesis, monitoring
 * timeline, and scoreboard directly in the document.
 */
export const Route = createFileRoute('/dd/$slug')({
  component: ThesisRoute,
  loader: async ({ params }) => {
    const slug = thesisSlugFromPageAddress(params.slug)
    if (!slug) throw notFound()
    const page = await loadThesisPage({ data: slug })
    if (!page) throw notFound()
    return page
  },
  head: ({ loaderData }) => (loaderData ? thesisPageHead(loaderData.thesis) : {}),
})

function ThesisRoute() {
  return <ThesisPage page={Route.useLoaderData()} />
}
