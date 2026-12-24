import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { PricingScreen } from '../components/pricing-screen'
import { LegalLinks } from '../components/site-page'
import { useWorkspace } from '../components/spice-app'
import { appViewHead } from '../domain/site'

const CheckoutSearchSchema = z.object({
  checkout: z.enum(['success', 'canceled']).optional().catch(undefined),
})

export const Route = createFileRoute('/_app/pricing')({
  component: PricingView,
  head: () => appViewHead('/pricing'),
  validateSearch: (search) => CheckoutSearchSchema.parse(search),
})

function PricingView() {
  const { authError, viewer } = useWorkspace()
  const { checkout } = Route.useSearch()
  return (
    <>
      <PricingScreen
        authError={authError}
        checkoutResult={checkout}
        signedIn={Boolean(viewer)}
      />
      <nav aria-label="Legal and support" className="connect-footer app-footer">
        <LegalLinks />
      </nav>
    </>
  )
}
