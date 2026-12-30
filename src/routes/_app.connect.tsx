import { createFileRoute } from '@tanstack/react-router'

import { ConnectScreen } from '../components/connect-screen'
import { useWorkspace } from '../components/spice-app'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/connect')({
  component: ConnectView,
  head: () => appViewHead('/connect'),
})

function ConnectView() {
  const { authError, viewer } = useWorkspace()
  return <ConnectScreen authError={authError} owner={viewer?.role === 'owner'} signedIn={Boolean(viewer)} />
}
