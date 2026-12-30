import { createFileRoute, Link } from '@tanstack/react-router'

import { SitePage } from '../components/site-page'
import { PRIVACY_EMAIL, publicPageHead } from '../domain/site'

export const Route = createFileRoute('/privacy')({
  component: PrivacyPage,
  head: () => publicPageHead({
    description: 'What spicytrade stores, what it never stores, and who else handles your data.',
    path: '/privacy',
    title: 'Privacy',
  }),
})

function PrivacyPage() {
  return (
    <SitePage title="Privacy policy">
      <p className="site-effective">Effective <time dateTime="2026-12-30">December 30, 2026</time></p>
      <section>
        <h2>What spicytrade stores</h2>
        <p>If you sign in: your Google name, email, and profile picture link; your Google sign-in tokens, encrypted; your sessions, which may record your IP address and browser; your ticker favorites; the computers you sign in and the tokens you create (a name and a digest, never the token itself) and when each was last used; and the agent apps you approve. While you connect tastytrade, a pending record that holds no credential exists for a few minutes and is then deleted.</p>
        <p>If your agent records evidence, it is shown publicly under the byline you choose; the link to your account is never shown. Catalysts your agent records are shown publicly without attribution. Every order placed through spicytrade is kept with its brokerage account number, so an unclear submission can be checked against the broker&apos;s order history.</p>
        <p>If you ask spicytrade to watch a position: the ticker, contract, entry price, dates, your reason, and what would prove it wrong, with the alerts found for it. There is no field for quantity, account, or balance. Alerts are emailed to your sign-in address. You can delete a position and its alerts any time on the <Link to="/connect">Connect</Link> tab.</p>
        <p>Symbols that anyone looks up, adds through an agent, or trades join a shared watchlist that is not linked to anyone.</p>
      </section>
      <section>
        <h2>What spicytrade never stores</h2>
        <p>The brokerage credential your agent uses stays in your computer&apos;s keyring. It passes through spicytrade only in memory, when you connect and when spicytrade on your computer exchanges it for a short-lived access token. Balances, positions, and order history are read from your broker only on a request that presents that token, and are not saved. Your agent runs on your own machine, not here.</p>
        <p>If you connect tastytrade on this website to see quotes, that login can read your tastytrade account but cannot trade. spicytrade uses it only for quotes and volatility. It is kept encrypted in cookies in your own browser, never in spicytrade&apos;s database, and only spicytrade&apos;s server can unlock it. The quotes it returns are shown to you and not saved. Disconnecting asks tastytrade to revoke it and removes it from your browser; signing out removes it too, as does a month without use.</p>
      </section>
      <section>
        <h2>Cookies and browser storage</h2>
        <p>spicytrade sets a sign-in cookie, two cookies that let a page recover from a broken update, and, if you connect tastytrade here, the cookies that hold that connection. Your browser also keeps your preferences and the latest watchlist so pages open quickly. There are no advertising or analytics cookies.</p>
      </section>
      <section>
        <h2>Who else handles data</h2>
        <p>Cloudflare hosts spicytrade, its database, its request logs, its alert emails, and cookie-free Web Analytics for page views and load performance. Google handles sign-in, and when your profile picture is shown, your browser loads it directly from Google. tastytrade supplies market data and, on requests that present your credential, your account data and orders. Google Gemini and Yahoo Finance receive symbols and company names for research and price history, never your identity. The agent you connect receives what its tools return, under its provider&apos;s terms. spicytrade does not sell personal data or use it for advertising.</p>
      </section>
      <section>
        <h2>Your choices</h2>
        <p>You can sign out computers and revoke tokens under Signed-in computers on the <Link to="/connect">Connect</Link> tab and clear browser storage at any time. To request access, correction, or deletion, email <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>. Deleting your account removes your profile, sessions, favorites, tokens, approved apps, watched positions, and recorded evidence. Order records are kept so past trades stay verifiable. Material changes to this policy will appear here with a new effective date.</p>
      </section>
    </SitePage>
  )
}
