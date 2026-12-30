import { createFileRoute } from '@tanstack/react-router'

import { handleWatchedPositionsRequest } from '../server/watched-positions'
import { appEnv } from '../server/worker-env'

const handle = ({ request }: { request: Request }) => handleWatchedPositionsRequest(request, appEnv)

export const Route = createFileRoute('/api/watched-positions')({
  server: { handlers: { DELETE: handle, GET: handle, POST: handle } },
})
