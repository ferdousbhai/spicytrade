import { Button } from '#/components/ui/button'
import { connectTastytrade, useConnectionAction } from '../data/member-quotes'

/** The one way to quotes: tastytrade licenses them to each customer, so they need a login. */
export function ConnectTastytrade({ signedIn }: { signedIn: boolean }) {
  const { phase, run } = useConnectionAction(connectTastytrade)
  if (!signedIn) {
    return <p className="connect-quotes">Sign in to connect tastytrade for live quotes and volatility.</p>
  }
  return (
    <div className="connect-quotes">
      <Button disabled={phase === 'working'} onClick={run} size="sm" type="button">Connect tastytrade</Button>
      <p role={phase === 'failed' ? 'alert' : undefined}>
        {phase === 'failed'
          ? 'tastytrade could not be reached. Try again.'
          : 'Shows live quotes and volatility. Read-only: it can’t place orders.'}
      </p>
    </div>
  )
}
