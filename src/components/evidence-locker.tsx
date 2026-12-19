import { useState, type FormEvent } from 'react'
import { z } from 'zod'

import { sourceHost } from '../domain/https-url'
import {
  EVIDENCE_STANCES,
  EVIDENCE_STANCE_LABELS,
  MAX_EVIDENCE_BYLINE_LENGTH,
  MAX_EVIDENCE_NOTE_LENGTH,
  MAX_EVIDENCE_QUOTE_LENGTH,
  SymbolEvidenceSchema,
  type EvidenceStance,
  type SymbolEvidence,
  type SymbolEvidenceSubmission,
} from '../domain/symbol-evidence'
import { GoogleSignInButton, useViewer } from './auth-gate'
import { ArrowUpRight } from './icons'
import { nyDate } from './ny-time'

const SubmitSuccessSchema = z.object({
  evidence: z.array(SymbolEvidenceSchema),
  status: z.literal('recorded'),
})

const SubmitRejectedSchema = z.object({
  rejected: z.array(z.string()),
  status: z.literal('rejected'),
})

const SubmitErrorSchema = z.object({ error: z.string() })

function EvidenceCardList({ cards }: { cards: readonly SymbolEvidence[] }) {
  if (!cards.length) return <p className="public-page-meta">No verified quotes on file yet.</p>
  return (
    <ol className="evidence-cards">
      {cards.map((card) => {
        const stance: EvidenceStance = card.stance ?? 'neutral'
        return (
          <li className="evidence-card" data-stance={stance} key={card.id}>
            <div className="evidence-card-top">
              <span className="evidence-stance-pill" data-stance={stance}>
                {EVIDENCE_STANCE_LABELS[stance]}
              </span>
            </div>
            <blockquote>{card.quote}</blockquote>
            {card.note && <p className="evidence-note">{card.note}</p>}
            <p className="evidence-meta">
              {card.byline && <span>{card.byline}</span>}
              <a href={card.sourceUrl} rel="noreferrer" target="_blank">
                {sourceHost(card.sourceUrl)}<ArrowUpRight aria-hidden="true" />
              </a>
              <time dateTime={card.recordedAt}>{nyDate.format(new Date(card.recordedAt))}</time>
            </p>
          </li>
        )
      })}
    </ol>
  )
}

function EvidenceSubmissionForm({
  onRecorded,
  symbol,
  thesisId,
}: {
  onRecorded: (cards: SymbolEvidence[]) => void
  symbol: string
  thesisId?: string
}) {
  const auth = useViewer()
  const [stance, setStance] = useState<EvidenceStance>('supporting')
  const [sourceUrl, setSourceUrl] = useState('')
  const [quote, setQuote] = useState('')
  const [note, setNote] = useState('')
  const [byline, setByline] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)

  if (auth.phase === 'checking') {
    return <p className="public-page-meta">Checking session…</p>
  }
  if (auth.phase !== 'ready' || !auth.user) {
    return (
      <div className="evidence-auth-gate">
        <p>Sign in to attach verified supporting or kill-switch quotes.</p>
        <GoogleSignInButton compact />
      </div>
    )
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    setSubmitting(true)
    setFeedback(null)
    try {
      const body: SymbolEvidenceSubmission = {
        quote,
        sourceUrl,
        stance,
        symbol,
      }
      if (note.trim()) body.note = note.trim()
      if (byline.trim()) body.byline = byline.trim()
      if (thesisId) body.thesisId = thesisId

      const response = await fetch('/api/symbol-evidence', {
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
      const json = await response.json().catch(() => null)
      if (response.ok) {
        const ok = SubmitSuccessSchema.safeParse(json)
        if (ok.success) {
          onRecorded(ok.data.evidence)
          setSourceUrl('')
          setQuote('')
          setNote('')
          setFeedback({ kind: 'ok', text: 'Verified on source page and added.' })
          return
        }
      }
      const rejected = SubmitRejectedSchema.safeParse(json)
      if (rejected.success) {
        setFeedback({ kind: 'error', text: rejected.data.rejected.join(' ') })
        return
      }
      const err = SubmitErrorSchema.safeParse(json)
      setFeedback({ kind: 'error', text: err.success ? err.data.error : 'Could not verify this quote.' })
    } catch {
      setFeedback({ kind: 'error', text: 'Network error while verifying quote.' })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form className="evidence-form" onSubmit={(event) => void submit(event)}>
      <div aria-label="Evidence stance" className="watch-filters" role="group">
        {EVIDENCE_STANCES.map((candidate) => (
          <button
            aria-pressed={stance === candidate}
            className="watch-filter-chip"
            key={candidate}
            onClick={() => setStance(candidate)}
            type="button"
          >
            {EVIDENCE_STANCE_LABELS[candidate]}
          </button>
        ))}
      </div>
      <label className="evidence-field">
        <span>Source URL (HTTPS)</span>
        <input
          onChange={(event) => setSourceUrl(event.target.value)}
          placeholder="https://www.sec.gov/Archives/edgar/data/..."
          required
          type="url"
          value={sourceUrl}
        />
      </label>
      <label className="evidence-field">
        <span>Exact quote from page</span>
        <textarea
          maxLength={MAX_EVIDENCE_QUOTE_LENGTH}
          onChange={(event) => setQuote(event.target.value)}
          placeholder="Paste the exact sentence; the server re-reads the page to verify."
          required
          rows={3}
          value={quote}
        />
      </label>
      <div className="evidence-optional-row">
        <label className="evidence-field">
          <span>Your reading (optional)</span>
          <input
            maxLength={MAX_EVIDENCE_NOTE_LENGTH}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Why this supports or breaks the thesis"
            type="text"
            value={note}
          />
        </label>
        <label className="evidence-field">
          <span>Public handle (optional)</span>
          <input
            maxLength={MAX_EVIDENCE_BYLINE_LENGTH}
            onChange={(event) => setByline(event.target.value)}
            placeholder="e.g. value_leaps"
            type="text"
            value={byline}
          />
        </label>
      </div>
      <div className="evidence-form-foot">
        <button className="evidence-submit-btn" disabled={submitting} type="submit">
          {submitting ? 'Verifying on source page…' : 'Verify & attach quote'}
        </button>
        {feedback && (
          <p className="evidence-feedback" data-kind={feedback.kind} role="status">
            {feedback.text}
          </p>
        )}
      </div>
    </form>
  )
}

/**
 * Verified Evidence & Counter-Evidence Locker shared by `/options/$symbol` and `/dd/$slug`.
 * Every card was re-read word-for-word by Cloudflare Browser Run; signed-in members can attach
 * new supporting or kill-switch quotes right from the page.
 */
export function EvidenceLocker({
  initialEvidence,
  symbol,
  thesisId,
}: {
  initialEvidence: readonly SymbolEvidence[]
  symbol: string
  thesisId?: string
}) {
  const [submitted, setSubmitted] = useState<{ cards: SymbolEvidence[]; symbol: string } | undefined>(undefined)
  const [composerOpen, setComposerOpen] = useState(false)
  const cards = submitted?.symbol === symbol ? submitted.cards : initialEvidence

  return (
    <section aria-labelledby="symbol-evidence-title" className="symbol-card evidence-locker-card">
      <div className="symbol-card-head">
        <div>
          <h2 id="symbol-evidence-title">Verified evidence &amp; counter-evidence</h2>
          <p className="public-page-meta">Every quote is verified word-for-word on its primary HTTPS source.</p>
        </div>
        <button
          aria-expanded={composerOpen}
          className="watch-filter-chip"
          onClick={() => setComposerOpen((open) => !open)}
          type="button"
        >
          {composerOpen ? 'Close' : '+ Add quote'}
        </button>
      </div>
      {composerOpen && (
        <EvidenceSubmissionForm
          onRecorded={(next) => setSubmitted({ cards: next, symbol })}
          symbol={symbol}
          thesisId={thesisId}
        />
      )}
      <EvidenceCardList cards={cards} />
    </section>
  )
}
