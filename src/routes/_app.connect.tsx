import { createFileRoute } from '@tanstack/react-router'

import { ConnectScreen } from '../components/connect-screen'
import { LegalLinks } from '../components/site-page'
import { useWorkspace } from '../components/spice-app'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/connect')({
  component: ConnectView,
  head: () => appViewHead('/connect'),
})

function ConnectView() {
  const { authError, owner, viewer } = useWorkspace()
  return (
    <>
      <ConnectScreen authError={authError} owner={owner} signedIn={Boolean(viewer)} />
      {/* The top bar has no room for these on a phone, so the view about the reader's own
          account carries them for every width. */}
      <nav aria-label="Legal and support" className="connect-footer app-footer">
        <LegalLinks />
      </nav>
    </>
  )
}
