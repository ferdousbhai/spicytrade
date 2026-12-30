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
        <p>If you sign in: your Google name, email, and profile picture link; your Google sign-in tokens, encrypted; your sessions, which may record your IP address and browser; your ticker favorites; the computers you sign in and the tokens you create (a name and a digest, never the token itself) and when each was last used; the agent apps you approve; and, when you connect a brokerage, a keyed digest of your brokerage user ID to check plan standing on direct connectors (never a broker token, email, or account number). While you connect a brokerage, a pending record that holds no long-lived credential exists for a few minutes and is then deleted.</p>
        <p>If you subscribe to spicytrade Pro: your Stripe customer ID, subscription ID, plan, billing interval, subscription status, whether you have used the introductory trial, and trial/billing period and update timestamps. Payment cards, billing addresses, and invoices stay with Stripe and are never stored by spicytrade.</p>
        <p>If your agent records evidence, it is shown publicly under the byline you choose; the link to your account is never shown. Catalysts your agent records are shown publicly without attribution. Every order placed through spicytrade is kept with a keyed digest of its brokerage account (never the raw account number), so an unclear submission can be checked against the broker&apos;s order history.</p>
        <p>If you ask spicytrade to watch a position: the ticker, contract, entry price, dates, optional end-of-day price or daily-move thresholds, your reason, and what would prove it wrong, with the alerts found for it. There is no field for quantity, account, or balance. Pro position monitoring checks those positions against public SEC filings, catalysts, dates, contract expiry, and Yahoo Finance end-of-day closes (never brokerage quotes). Alerts are emailed to your sign-in address. You can view or delete a position and its alerts any time on the <Link to="/connect">Connect</Link> tab.</p>
        <p>Symbols that anyone looks up, adds, watches, or trades join a shared watchlist that is not linked to anyone.</p>
      </section>
      <section>
        <h2>What spicytrade never stores</h2>
        <p>Long-lived brokerage credentials (for tastytrade, Alpaca, or any other supported brokerage) are never stored in spicytrade&apos;s database. When you use the local CLI, your credential stays in your computer&apos;s keyring and only a short-lived access token is forwarded per request; during connection or token refresh through spicytrade&apos;s OAuth app, a refresh token passes through spicytrade only in memory. On the direct tastytrade MCP connector, tastytrade&apos;s refresh token is returned to your AI client encrypted inside its OAuth refresh token rather than saved here. Balances, positions, and order history are read from your broker only on a request that presents a short-lived access token, and are not saved. Your agent runs on your own machine or AI client, not here.</p>
        <p>If you connect tastytrade on this website to see quotes, that login uses read-only scope and cannot trade. spicytrade uses it only for quotes and volatility. It stays encrypted (AEAD-sealed) in cookies in your own browser bound to your account, never in spicytrade&apos;s database, and only spicytrade&apos;s server can unlock it. The quotes it returns stay in memory and are not saved. Disconnecting asks tastytrade to revoke it and removes it from your browser; signing out removes it too, as does a month without use.</p>
      </section>
      <section>
        <h2>Cookies and browser storage</h2>
        <p>spicytrade sets a sign-in cookie, two cookies that let a page recover from a broken update, a temporary security cookie while you approve a direct brokerage connection, and, if you connect tastytrade here for quotes, the encrypted cookies that hold that connection. Your browser also keeps your preferences and the latest watchlist so pages open quickly. There are no advertising or analytics cookies.</p>
      </section>
      <section>
        <h2>Who else handles data</h2>
        <p>Cloudflare hosts spicytrade, its database, its request logs, its alert emails, and cookie-free Web Analytics for page views and load performance. Google handles sign-in, and when your profile picture is shown, your browser loads it directly from Google. Stripe processes Pro subscription payments and hosts the Stripe Billing Portal under Stripe&apos;s own privacy policy, receiving your email and payment details when you subscribe or manage billing. On requests that present your brokerage credential, your connected broker (such as tastytrade or Alpaca) supplies your live quotes, option chains, account data, and order execution; tastytrade also answers spicytrade&apos;s allowlisted lookup for public instrument names and trading sessions. Yahoo Finance supplies end-of-day closes, 1-year daily price history, and public positioning data for the watchlist and Pro position price and move alerts, and Google Gemini receives symbols and company names for catalyst research; neither receives your identity. The agent you connect receives what its tools return, under its provider&apos;s terms. spicytrade does not sell personal data or use it for advertising.</p>
      </section>
      <section>
        <h2>Your choices</h2>
        <p>You can sign out computers and revoke tokens under Signed-in computers on the <Link to="/connect">Connect</Link> tab, manage or cancel a Pro subscription in the Stripe Billing Portal from the <Link to="/pricing">Pricing</Link> page, and clear browser storage at any time. To request access, correction, or deletion, email <a href={`mailto:${PRIVACY_EMAIL}`}>{PRIVACY_EMAIL}</a>. Deleting your account removes your profile, sessions, favorites, tokens, approved apps, watched positions, recorded evidence, brokerage entitlement links, and stored Stripe billing rows from spicytrade&apos;s database. Cancel any active Pro subscription in the Stripe Billing Portal first, or include cancellation with your deletion request so we cancel it in Stripe when removing your account; Stripe may retain payment and invoice records under its own privacy policy and legal obligations. Order records are kept without raw account numbers so past trades stay verifiable. Material changes to this policy will appear here with a new effective date.</p>
      </section>
    </SitePage>
  )
}
