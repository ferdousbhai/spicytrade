import { createFileRoute } from '@tanstack/react-router'

import { llmsTxt } from '../server/llms-txt'

// A route rather than a file in `public/`, so it is built from the constants the app itself uses.
export const Route = createFileRoute('/llms.txt')({
  server: {
    handlers: {
      GET: () => new Response(llmsTxt(), {
        headers: { 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/markdown; charset=utf-8' },
      }),
    },
  },
})
