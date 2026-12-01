import { createFileRoute } from '@tanstack/react-router'

import { BriefView } from '../components/spice-app'
import { appViewHead } from '../domain/site'

export const Route = createFileRoute('/_app/brief')({
  component: BriefView,
  head: () => appViewHead('/brief'),
})
