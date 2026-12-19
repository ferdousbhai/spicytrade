import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { errorName, toError } from '../domain/failure'
import { MAX_CITED_SOURCE_TITLE_LENGTH, MAX_CITED_SOURCE_URL_LENGTH } from '../domain/https-url'
import { EquitySymbolSchema } from '../domain/instrument'
import {
  EVIDENCE_STANCES,
  MAX_EVIDENCE_BYLINE_LENGTH,
  MAX_EVIDENCE_NOTE_LENGTH,
  MAX_EVIDENCE_QUOTE_LENGTH,
  type SymbolEvidenceSubmission,
} from '../domain/symbol-evidence'
import { ThesisSlugSchema } from '../domain/thesis'
import { CallerVisibleError } from '../server/caller-visible-error'
import { authenticateRequest, jsonNoStore } from '../server/http'
import { readSymbolEvidence } from '../server/symbol-evidence'
import { recordSymbolEvidence } from '../server/symbol-evidence-tool'
import { appEnv } from '../server/worker-env'

const OptionalTrimmedString = (max: number) => z.string()
  .transform((value) => value.trim())
  .pipe(z.string().max(max))
  .transform((value) => (value.length > 0 ? value : undefined))
  .optional()

const SubmitEvidenceRequestSchema = z.strictObject({
  byline: OptionalTrimmedString(MAX_EVIDENCE_BYLINE_LENGTH),
  note: OptionalTrimmedString(MAX_EVIDENCE_NOTE_LENGTH),
  quote: z.string().trim().min(1).max(MAX_EVIDENCE_QUOTE_LENGTH),
  sourceTitle: OptionalTrimmedString(MAX_CITED_SOURCE_TITLE_LENGTH),
  sourceUrl: z.string().trim().min(1).max(MAX_CITED_SOURCE_URL_LENGTH),
  stance: z.enum(EVIDENCE_STANCES).optional(),
  symbol: EquitySymbolSchema,
  thesisId: ThesisSlugSchema.optional(),
})

/**
 * Authenticated browser endpoint for submitting verified supporting or kill-switch evidence on
 * `/options/$symbol` and `/dd/$slug`. Routes through the exact same Browser-Run word-for-word
 * citation verifier as the MCP `record_evidence` tool and returns the exact refusal reason when
 * the quote cannot be found verbatim on the cited HTTPS page.
 */
export const Route = createFileRoute('/api/symbol-evidence')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authenticated = await authenticateRequest(request, appEnv, true)
        if ('response' in authenticated) return authenticated.response
        if (!appEnv.DB) return jsonNoStore({ error: 'Evidence store is unavailable.' }, { status: 503 })
        const parsed = SubmitEvidenceRequestSchema.safeParse(await request.json().catch(() => null))
        if (!parsed.success) {
          return jsonNoStore({
            error: 'Check the URL, exact quote (<= 300 chars), and optional note/handle bounds.',
          }, { status: 400 })
        }
        try {
          const input = parsed.data
          const payload: SymbolEvidenceSubmission = {
            quote: input.quote,
            sourceUrl: input.sourceUrl,
            symbol: input.symbol,
          }
          if (input.byline !== undefined) payload.byline = input.byline
          if (input.note !== undefined) payload.note = input.note
          if (input.sourceTitle !== undefined) payload.sourceTitle = input.sourceTitle
          if (input.stance !== undefined) payload.stance = input.stance
          if (input.thesisId !== undefined) payload.thesisId = input.thesisId

          const result = await recordSymbolEvidence(appEnv, authenticated.identity.id, payload)
          if (result.status === 'rejected') {
            return jsonNoStore(result, { status: 422 })
          }
          const evidence = await readSymbolEvidence(appEnv.DB, result.symbol)
          return jsonNoStore({
            evidence,
            id: result.id,
            status: 'recorded',
            symbol: result.symbol,
          })
        } catch (error) {
          if (error instanceof CallerVisibleError) {
            return jsonNoStore({ error: 'Quote verification is temporarily unavailable.' }, { status: 503 })
          }
          console.error('SymbolEvidenceSubmitFailed', errorName(toError(error)))
          return jsonNoStore({ error: 'Could not verify and store evidence right now.' }, { status: 503 })
        }
      },
    },
  },
})
