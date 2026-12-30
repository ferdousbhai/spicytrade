import { type OptionGreeksReadResult, type QuoteToken } from './market-feed-contracts'


interface BrokerGateRpcStub {
  acquire(): Promise<void>
  acquireMutation(): Promise<string>
  renewMutation(token: string): Promise<boolean>
  releaseMutation(token: string): Promise<void>
}

interface BrokerGateNamespace {
  getByName(name: string): BrokerGateRpcStub
}

interface MarketFeedRpcStub {
  fetch(request: Request): Promise<Response>
  readOptionGreeks(streamerSymbols: readonly string[], quoteToken: QuoteToken): Promise<OptionGreeksReadResult>
}

interface MarketFeedNamespace {
  getByName(name: string): MarketFeedRpcStub
}

/** The structured form of Email Sending's `send`, narrowed to what an alert uses. */
interface EmailSender {
  send(message: {
    from: { email: string; name: string }
    html: string
    replyTo: string
    subject: string
    text: string
    to: string
  }): Promise<{ messageId: string }>
}

export interface RequestLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface AppEnv {
  PUBLIC_READ_LIMITER?: RequestLimiter
  OAUTH_REGISTRATION_LIMITER?: RequestLimiter
  ALPACA_API_BASE?: string
  ALPACA_DATA_API_BASE?: string
  ALPACA_OAUTH_AUTHORIZE_URL?: string
  ALPACA_OAUTH_CLIENT_ID?: string
  ALPACA_OAUTH_CLIENT_SECRET?: SecretsStoreSecret
  ALPACA_OAUTH_TOKEN_URL?: string
  AUTH_BASE_URL?: string
  BETTER_AUTH_SECRET?: string
  BROKER_GATE?: BrokerGateNamespace
  BROWSER?: BrowserRun
  DB?: D1Database
  EMAIL?: EmailSender
  GEMINI_API_KEY?: SecretsStoreSecret
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: SecretsStoreSecret
  MARKET_FEED?: MarketFeedNamespace
  OPENAI_APPS_CHALLENGE?: string
  OWNER_EMAIL?: string
  STRIPE_PORTAL_CONFIGURATION_ID?: string
  STRIPE_PRO_MONTHLY_PRICE_ID?: string
  STRIPE_PRO_YEARLY_PRICE_ID?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  TASTYTRADE_API_BASE?: string
  TASTYTRADE_CLIENT_SECRET?: SecretsStoreSecret
  TASTYTRADE_OAUTH_CLIENT_ID?: string
  TASTYTRADE_OAUTH_CLIENT_SECRET?: SecretsStoreSecret
  TASTYTRADE_REFRESH_TOKEN?: SecretsStoreSecret
}
