import { createFileRoute, Link } from '@tanstack/react-router'

import { SitePage } from '../components/site-page'
import { LEGAL_EMAIL, pageTitle } from '../domain/site'

export const Route = createFileRoute('/terms')({
  component: TermsPage,
  head: () => ({
    meta: [
      { title: pageTitle('Terms') },
      { name: 'description', content: 'Terms governing use of the spicytrade options-intelligence application.' },
    ],
  }),
})

function TermsPage() {
  return (
    <SitePage title="Terms of use">
      <p className="site-effective">Effective <time dateTime="2026-09-25">September 25, 2026</time></p>
      <section>
        <h2>1. Agreement</h2>
        <p>By using spicytrade, you agree to these terms, the <Link to="/privacy">Privacy Policy</Link>, and the <Link to="/disclosures">Risk Disclosures</Link>, which are part of these terms. If you do not agree, do not use spicytrade.</p>
      </section>
      <section>
        <h2>2. Acceptable use</h2>
        <p>Use spicytrade only lawfully and only through accounts you are authorized to use. You are responsible for your sign-in methods, agent tokens, brokerage credentials, and devices. Do not probe, bypass, overload, or interfere with spicytrade or another user’s data.</p>
      </section>
      <section>
        <h2>3. No advice; your trades are yours</h2>
        <p>spicytrade is software. It does not give personalized investment, legal, tax, or accounting advice and is not a fiduciary. When your agent asks it to, spicytrade places orders through your own brokerage credentials; you make every decision, bear every loss, and should verify orders, fills, and prices with your broker. Your broker and other providers control their own services, data, executions, fees, and terms.</p>
      </section>
      <section>
        <h2>4. Changes and availability</h2>
        <p>spicytrade may change, be interrupted, or be withdrawn at any time. We may update these terms by posting a new effective date; using spicytrade afterward means you accept them.</p>
      </section>
      <section>
        <h2>5. No warranty; limited liability</h2>
        <p>To the fullest extent permitted by law, spicytrade is provided “as is” and “as available,” without warranties of accuracy, fitness for a purpose, non-infringement, uninterrupted operation, or trading results, and spicytrade is not liable for indirect, incidental, special, or consequential damages or for trading losses arising from its use.</p>
      </section>
      <section>
        <h2>6. Contact</h2>
        <p>Send questions and legal notices to <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.</p>
      </section>
    </SitePage>
  )
}
