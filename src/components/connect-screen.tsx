import { useEffect, useState, useSyncExternalStore } from 'react'
import { z } from 'zod'

import './connect-fonts.css'

import { Alert, AlertDescription, AlertTitle } from '#/components/ui/alert'
import { Button } from '#/components/ui/button'
import { Input } from '#/components/ui/input'
import { Spinner } from '#/components/ui/spinner'
import {
  MAX_MCP_TOKEN_LABEL_LENGTH,
  McpTokenIssuedResponseSchema,
  McpTokenListResponseSchema,
  type McpTokenMetadata,
} from '../domain/mcp-tokens'
import { OAuthAppListResponseSchema, type OAuthApp } from '../domain/oauth-apps'
import { toError } from '../domain/failure'
import { GoogleSignInButton } from './auth-gate'
import { CopyBlock } from './copy-block'
import {
  INSTALL_SCRIPT_URL,
  MCP_ENDPOINT,
  MCP_MEMBER_ENDPOINT,
  MCP_TASTYTRADE_ENDPOINT,
} from '../domain/site'
import { CONNECT_PROMPT } from '../server/connect-guide'

/** The name every client's config knows the server by; `spicytrade setup` adds it under this too. */
const MCP_SERVER_NAME = 'spicytrade'
const ADD_COMMANDS = {
  agy: `agy mcp add ${MCP_SERVER_NAME} ${MCP_ENDPOINT}`,
  claude: `claude mcp add --transport http ${MCP_SERVER_NAME} ${MCP_ENDPOINT}`,
  'claude-app': undefined,
  codex: `codex mcp add ${MCP_SERVER_NAME} --url ${MCP_ENDPOINT}`,
  gemini: undefined,
  grok: `grok mcp add --transport http ${MCP_SERVER_NAME} ${MCP_ENDPOINT}`,
  other: undefined,
} satisfies Record<AgentClient, string | undefined>
/**
 * The whole path for an agent on the member's own computer: it installs the CLI from this site and
 * runs `spicytrade setup`, which signs in and connects tastytrade on one approved link, and adds
 * the server to the agents it finds. Running it again updates it.
 */
const INSTALL_COMMAND = `curl -fsSL ${INSTALL_SCRIPT_URL} | bash`

/**
 * The clients the page has exact commands or connector URLs for, and "Other" for everything else
 * that speaks Streamable HTTP. Picking one shows only its setup so the page stays compact.
 */
const AGENT_CLIENTS = ['gemini', 'claude-app', 'claude', 'codex', 'agy', 'grok', 'other'] as const
type AgentClient = (typeof AGENT_CLIENTS)[number]
const AGENT_CLIENT_NAMES = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  'claude-app': 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  grok: 'Grok',
  other: 'Other',
} satisfies Record<AgentClient, string>
/**
 * A per-browser convenience only. Storage that is missing or refuses (a private window, blocked
 * site data) keeps the choice in memory for the visit instead, and a first visit shows the first
 * client.
 */
const AGENT_CLIENT_STORAGE_KEY = 'spice.connect-client.v1'
let unstoredClient: AgentClient | undefined
const clientListeners = new Set<() => void>()

function subscribeToClient(listener: () => void): () => void {
  clientListeners.add(listener)
  return () => { clientListeners.delete(listener) }
}

function readClient(): AgentClient {
  try {
    const stored = localStorage.getItem(AGENT_CLIENT_STORAGE_KEY)
    return AGENT_CLIENTS.find((client) => client === stored) ?? unstoredClient ?? 'gemini'
  } catch {
    return unstoredClient ?? 'gemini'
  }
}

function chooseClient(next: AgentClient) {
  try {
    localStorage.setItem(AGENT_CLIENT_STORAGE_KEY, next)
  } catch {
    unstoredClient = next
  }
  for (const listener of clientListeners) listener()
}

function ClientPicker({ client, onChange }: { client: AgentClient; onChange: (client: AgentClient) => void }) {
  return (
    <fieldset className="connect-picker">
      <legend>Client</legend>
      <div>
        {AGENT_CLIENTS.map((option) => (
          <label key={option}>
            <input
              checked={client === option}
              name="agent-client"
              onChange={() => onChange(option)}
              type="radio"
              value={option}
            />
            <span>{AGENT_CLIENT_NAMES[option]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

/** The shape every failing handler in api.mcp-tokens returns. */
const ErrorResponseSchema = z.object({ error: z.string() })

/**
 * A 2xx body that is not the documented shape is a server or deploy mismatch, not something the
 * member can act on, and a Zod issue list is not something they can read.
 */
const UNEXPECTED_RESPONSE = 'spicytrade answered with something unexpected. Reload the page and try again.'

async function readJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    // The server's own message is the useful one -- it names the token cap, or says the store
    // is unavailable. Anything that does not parse is reported generically rather than guessed at.
    throw new Error(ErrorResponseSchema.safeParse(body).data?.error ?? 'Request failed')
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new Error(UNEXPECTED_RESPONSE)
  return parsed.data
}

function useAgentTokens() {
  const [tokens, setTokens] = useState<McpTokenMetadata[]>()
  // A failed list read and a failed action are different facts: a create that succeeds says
  // nothing about the list, so it clears its own error but never the read's.
  const [listError, setListError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  /** Which action is in flight, so only its own button shows it working. */
  const [pending, setPending] = useState<{ kind: 'issue' } | { kind: 'revoke'; tokenId: string }>()
  /**
   * Shown once, held only in this component's state, never re-fetchable. Its id travels with it
   * so revoking that very token also takes it off the screen.
   */
  const [issued, setIssued] = useState<{ token: string; tokenId: string }>()

  // Mirrors useViewer: the first read is owned by the effect and abandoned on unmount, so a
  // slow response can never write into a component that has gone away. After that the list
  // changes only through create and revoke, whose answers carry what changed.
  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/mcp-tokens', { credentials: 'same-origin', signal: controller.signal })
      .then((response) => readJson(response, McpTokenListResponseSchema))
      .then((body) => { setTokens(body.tokens) })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setListError(toError(cause)?.message ?? 'Signed-in computers could not be loaded.')
      })
    return () => controller.abort()
  }, [])

  /** True only while the first read is in flight, so a failed read does not spin forever. */
  const loading = tokens === undefined && listError === undefined

  // Reports whether the token was created, so the caller can keep what the member typed when
  // it was not — a refusal at the token cap is the case where retyping the name is wasted.
  const issue = async (label: string): Promise<boolean> => {
    setPending({ kind: 'issue' })
    try {
      const body = await readJson(await fetch('/api/mcp-tokens', {
        body: JSON.stringify({ label }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }), McpTokenIssuedResponseSchema)
      // The create answers with the new token's metadata, so the list grows from that rather than
      // from a second read: a re-read that failed would report a created token as not created.
      setIssued({ token: body.token, tokenId: body.tokenMetadata.tokenId })
      // Only a list that was actually read grows; one that never loaded stays unknown rather
      // than being shown as just the new token.
      setTokens((current) => current && [...current, body.tokenMetadata])
      setActionError(undefined)
      return true
    } catch (cause) {
      setActionError(toError(cause)?.message ?? 'The token could not be created')
      return false
    } finally {
      setPending(undefined)
    }
  }

  const revoke = async (tokenId: string) => {
    setPending({ kind: 'revoke', tokenId })
    try {
      // A revoke answers with the remaining list, so it is read here rather than fetched again.
      const body = await readJson(await fetch('/api/mcp-tokens', {
        body: JSON.stringify({ tokenId }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'DELETE',
      }), McpTokenListResponseSchema)
      setTokens(body.tokens)
      setIssued((current) => (current?.tokenId === tokenId ? undefined : current))
      setActionError(undefined)
    } catch (cause) {
      setActionError(toError(cause)?.message ?? 'The token could not be revoked')
    } finally {
      setPending(undefined)
    }
  }

  return { actionError, issue, issued, listError, loading, pending, revoke, tokens }
}

function useOAuthApps() {
  const [apps, setApps] = useState<OAuthApp[]>()
  const [listError, setListError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [revokingClientId, setRevokingClientId] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/oauth-apps', { credentials: 'same-origin', signal: controller.signal })
      .then((response) => readJson(response, OAuthAppListResponseSchema))
      .then((body) => { setApps(body.apps) })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setListError(toError(cause)?.message ?? 'Connected apps could not be loaded.')
      })
    return () => controller.abort()
  }, [])

  const loading = apps === undefined && listError === undefined

  const revoke = async (clientId: string) => {
    setRevokingClientId(clientId)
    try {
      const body = await readJson(await fetch('/api/oauth-apps', {
        body: JSON.stringify({ clientId }),
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        method: 'DELETE',
      }), OAuthAppListResponseSchema)
      setApps(body.apps)
      setActionError(undefined)
    } catch (cause) {
      setActionError(toError(cause)?.message ?? 'The connected app could not be revoked')
    } finally {
      setRevokingClientId(undefined)
    }
  }

  return { actionError, apps, listError, loading, revoke, revokingClientId }
}

/**
 * The page reads the same signed in or not: installing needs no web session, since the CLI's own
 * sign-in opens the browser. Only headless tokens and OAuth apps, which belong to an account,
 * wait for one.
 */
export function ConnectScreen({ authError, owner, signedIn }: { authError?: string; owner: boolean; signedIn: boolean }) {
  // The server renders the first client; the browser's stored choice takes over on hydration.
  const client = useSyncExternalStore(subscribeToClient, readClient, (): AgentClient => 'gemini')
  // No header. Claude Code skips the OAuth flow entirely when a static `Authorization` is
  // configured, so handing one out as the default would ship the browser sign-in and guarantee
  // nobody ever reaches it.
  const publicCommand = ADD_COMMANDS[client]
  const isRemoteConnector = client === 'gemini' || client === 'claude-app'

  return (
    <section className="connect-screen">
      <header className="connect-hero-head">
        <div>
          <h1>Connect your agent</h1>
          <p>Quotes, option chains, and research over MCP; add the local CLI for tastytrade positions and guarded orders.</p>
        </div>
        <ol className="connect-flow-strip" aria-label="Setup steps">
          <li><span>01</span><strong>Paste prompt</strong></li>
          <li><span>02</span><strong>Approve link</strong></li>
          <li><span>03</span><strong>Keyring-backed trading</strong></li>
        </ol>
      </header>

      <section className="connect-card connect-card-featured">
        <div className="connect-card-head">
          <h2>Start in your agent</h2>
          <span className="connect-badge">Recommended</span>
        </div>
        <CopyBlock label="Prompt" value={CONNECT_PROMPT} />
        <p>Approve the link your agent prints; credentials stay in your OS keyring.</p>
        <p className="connect-note">macOS or Linux with local shell access only (not Windows).</p>
      </section>

      <section className="connect-card">
        <h2>Manual installation</h2>
        <CopyBlock label="Terminal" value={INSTALL_COMMAND} />
        <p>
          Requires Node.js 22+ on macOS or Linux (with secret-tool and a keyring). Re-run to update;{' '}
          <code>spicytrade setup</code> to repair; <code>spicytrade uninstall</code> to remove.
        </p>
      </section>

      <section className="connect-card">
        <h2>Without installing</h2>
        {/* `/mcp` serves the public tier without a credential, `/mcp/member` challenges with 401
            for spicytrade OAuth (research/live data), and `/mcp/tastytrade` challenges with 401
            pointing directly at tastytrade as the OAuth authorization server. */}
        <p>Remote OAuth for market data and research, or direct tastytrade OAuth using your own personal app.</p>
        <ClientPicker client={client} onChange={chooseClient} />
        {publicCommand
          ? <CopyBlock label={AGENT_CLIENT_NAMES[client]} value={publicCommand} />
          : isRemoteConnector
            ? (
                <>
                  <CopyBlock label="Research & live data" value={MCP_MEMBER_ENDPOINT} />
                  <CopyBlock label="Direct tastytrade (account & orders)" value={MCP_TASTYTRADE_ENDPOINT} />
                </>
              )
            : <CopyBlock label="Streamable HTTP server" value={MCP_ENDPOINT} />}
        {client === 'gemini' && (
          <>
            <p>
              Open{' '}
              <a href="https://gemini.google.com/customize/connectors" rel="noreferrer" target="_blank">
                Gemini Connectors
              </a>{' '}
              → Create custom app and paste a URL above. Works on Gemini web and mobile.
            </p>
            <p className="connect-note">
              For direct tastytrade, expand Additional settings in Gemini and click Copy redirect URI. Create a
              personal OAuth app on{' '}
              <a href="https://my.tastytrade.com" rel="noreferrer" target="_blank">my.tastytrade.com</a>{' '}
              (<code>read</code> and <code>trade</code> scopes, that redirect URI), then enter its Client ID and
              Client secret there. Google holds the refresh token; spicytrade never touches your tastytrade login.
            </p>
          </>
        )}
        {client === 'claude-app' && (
          <>
            <p>
              Open{' '}
              <a href="https://claude.ai/plugins/yours" rel="noreferrer" target="_blank">
                Claude Plugins
              </a>{' '}
              → Add → Add custom connector and paste a URL above. Works on Claude web, desktop, and mobile.
            </p>
            <p className="connect-note">
              For direct tastytrade, create a personal OAuth app on{' '}
              <a href="https://my.tastytrade.com" rel="noreferrer" target="_blank">my.tastytrade.com</a>{' '}
              (<code>read</code> and <code>trade</code> scopes, redirect URI{' '}
              <code>https://claude.ai/api/mcp/auth_callback</code>), then enter its Client ID and Client secret under
              Your own OAuth client. Anthropic holds the refresh token; spicytrade never touches your tastytrade login.
            </p>
          </>
        )}
        {!isRemoteConnector && (
          <p>
            Public data works without sign-in. For live quotes, chains, and Greeks:
            {client === 'claude' && <> run <code>/mcp</code>.</>}
            {client === 'codex' && <> run <code>codex mcp login {MCP_SERVER_NAME}</code>.</>}
            {client === 'agy' && <> authenticate this server in Antigravity.</>}
            {client === 'grok' && <> authenticate this server in Grok.</>}
            {client === 'other' && (
              <>
                {' '}use <code>{MCP_MEMBER_ENDPOINT}</code> for OAuth-first connectors,{' '}
                <code>{MCP_TASTYTRADE_ENDPOINT}</code> for direct tastytrade OAuth, or authenticate{' '}
                <code>{MCP_ENDPOINT}</code> in your client (in Muse: <code>muse mcp login {MCP_SERVER_NAME}</code>).
              </>
            )}
          </p>
        )}
      </section>

      <section className="connect-card connect-guards">
        <h2>Order guards</h2>
        <ul className="guard-grid">
          <li><strong>Defined risk</strong><span>Debit opens or verified closes only; no naked shorts.</span></li>
          <li><strong>Live chain</strong><span>Exact OCC contract resolution against current quotes.</span></li>
          <li><strong>Market guard</strong><span>Bounds fills against live bid/ask before routing.</span></li>
          <li><strong>Broker dry run</strong><span>Clean tastytrade preflight check on every order.</span></li>
        </ul>
        <p className="connect-note">
          spicytrade has no confirmation prompt; your agent handles confirmation.
        </p>
        {owner && (
          <p className="connect-owner-note">
            Owner tools: <code>read_watchlist</code> (provenance) and <code>manage_watchlist</code>{' '}
            (add or remove).
          </p>
        )}
      </section>

      {signedIn && (
        <section className="connect-card" data-connected-apps="true">
          <h2>Connected apps</h2>
          <ConnectedOAuthApps />
        </section>
      )}

      <section className="connect-card connect-computers-card" data-signed-in={signedIn ? 'true' : undefined}>
        {signedIn
          ? (
              <>
                <h2>Signed-in computers</h2>
                <HeadlessTokens />
              </>
            )
          : (
              <div className="connect-signin-bar">
                <div>
                  <h2>Signed-in computers</h2>
                  <p>Sign in to manage computers and headless tokens for unattended jobs.</p>
                  {authError && (
                    <Alert variant="destructive">
                      <AlertTitle>Sign in is unavailable</AlertTitle>
                      <AlertDescription>{authError}</AlertDescription>
                    </Alert>
                  )}
                </div>
                <div className="connect-signin-action">
                  <GoogleSignInButton callbackURL="/connect" />
                </div>
              </div>
            )}
      </section>
    </section>
  )
}

function ConnectedOAuthApps() {
  const { actionError, apps, listError, loading, revoke, revokingClientId } = useOAuthApps()
  const busy = revokingClientId !== undefined

  return (
    <>
      {listError && (
        <Alert variant="destructive">
          <AlertTitle>Connected apps could not be loaded</AlertTitle>
          <AlertDescription>{listError}</AlertDescription>
        </Alert>
      )}
      {loading && <Spinner />}
      {apps?.length === 0 && <p className="connect-empty">No connected OAuth apps yet.</p>}
      {apps && apps.length > 0 && (
        <ul className="connect-tokens">
          {apps.map((app) => (
            <li key={app.clientId}>
              <div>
                <strong>{app.name}</strong>
                <span>
                  {app.destination && app.destination !== app.name ? `${app.destination} · ` : ''}
                  connected {new Date(app.connectedAt).toLocaleDateString()}
                </span>
              </div>
              <Button disabled={busy} onClick={() => void revoke(app.clientId)} size="sm" variant="ghost">
                {revokingClientId === app.clientId ? <Spinner data-icon="inline-start" /> : null}
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      {actionError && (
        <Alert variant="destructive">
          <AlertTitle>Connected apps</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      )}
    </>
  )
}

function HeadlessTokens() {
  const { actionError, issue, issued, listError, loading, pending, revoke, tokens } = useAgentTokens()
  // Every token control waits for whichever action is in flight.
  const busy = pending !== undefined
  const [label, setLabel] = useState('')

  return (
    <>
      {/* What a member opens this section for most -- signing a computer out -- comes first; the
          token form for a machine without a browser follows. Each failure is reported beside the
          control that caused it, not at the top of a long page. */}
      {listError && (
        <Alert variant="destructive">
          <AlertTitle>Signed-in computers could not be loaded</AlertTitle>
          <AlertDescription>{listError}</AlertDescription>
        </Alert>
      )}

      {/* Only while the first read is in flight: once it has failed, the alert above the list is the
          answer, and a spinner beside it would claim a read that is no longer happening. */}
      {loading && <Spinner />}
      {tokens?.length === 0 && <p className="connect-empty">No computers or tokens yet.</p>}
      {tokens && tokens.length > 0 && (
        <ul className="connect-tokens">
          {tokens.map((token) => (
            <li key={token.tokenId}>
              <div>
                <strong>{token.label}</strong>
                <span>
                  {token.lastUsedAt
                    ? `last used ${new Date(token.lastUsedAt).toLocaleDateString()}`
                    : 'never used'}
                </span>
              </div>
              <Button disabled={busy} onClick={() => void revoke(token.tokenId)} size="sm" variant="ghost">
                {pending?.kind === 'revoke' && pending.tokenId === token.tokenId
                  ? <Spinner data-icon="inline-start" />
                  : null}
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}

      <p>For unattended jobs: market and research only, no brokerage access.</p>
      <form
        className="connect-issue"
        onSubmit={(event) => {
          event.preventDefault()
          const trimmed = label.trim()
          // Not before the first read answers: a list that lands after the create would not
          // carry the new token, and would replace the list that did.
          if (!trimmed || busy || loading) return
          void issue(trimmed).then((created) => { if (created) setLabel('') })
        }}
      >
        <Input
          aria-label="Token name"
          maxLength={MAX_MCP_TOKEN_LABEL_LENGTH}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Nightly job"
          value={label}
        />
        <Button disabled={busy || loading || !label.trim()} type="submit">
          {pending?.kind === 'issue' ? <Spinner /> : 'Create token'}
        </Button>
      </form>

      {actionError && (
        <Alert variant="destructive">
          <AlertTitle>Signed-in computers</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      )}

      {issued && <IssuedToken token={issued.token} />}
    </>
  )
}

/**
 * Both config blocks carry the freshly issued token, so the shortest path never splices a token
 * into a config by hand -- the token is shown exactly once, so that splice is the step with the
 * most to lose. They render only while it is on screen; the digest is all the server kept. The
 * header flag is Claude Code's; every other client takes the same entry as JSON.
 */
function IssuedToken({ token }: { token: string }) {
  const mcpConfig = JSON.stringify({
    mcpServers: { [MCP_SERVER_NAME]: { headers: { Authorization: `Bearer ${token}` }, type: 'http', url: MCP_ENDPOINT } },
  }, null, 2)
  const headlessCommand = `${ADD_COMMANDS.claude} --header "Authorization: Bearer ${token}"`
  return (
    <>
      <Alert>
        <AlertTitle>Copy this now</AlertTitle>
        <AlertDescription>Shown once. If lost, revoke it and create another.</AlertDescription>
      </Alert>
      <CopyBlock label="Your token" value={token} />
      <CopyBlock label="Claude Code" value={headlessCommand} />
      <CopyBlock label=".mcp.json" value={mcpConfig} />
    </>
  )
}
