-- Per-member Stripe subscription standing for SpicyTrade Pro.
--
-- Keyed by the Better Auth user id and cascaded away with the member row on account deletion,
-- matching favorites and agent tokens. Only opaque Stripe identifiers (`cus_...`, `sub_...`)
-- and subscription standing live here; payment methods and billing addresses stay with Stripe.
-- `trial_used` is monotonic (0 -> 1 once any trial or subscription starts) so a returning
-- canceled subscriber never receives a second 14-day free trial.
CREATE TABLE member_subscriptions (
  user_id                TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  stripe_customer_id     TEXT CHECK (stripe_customer_id IS NULL OR length(trim(stripe_customer_id)) > 0),
  stripe_subscription_id TEXT CHECK (stripe_subscription_id IS NULL OR length(trim(stripe_subscription_id)) > 0),
  plan                   TEXT NOT NULL CHECK (plan IN ('free', 'pro')),
  interval               TEXT CHECK (interval IS NULL OR interval IN ('month', 'year')),
  status                 TEXT NOT NULL CHECK (status IN (
    'none',
    'incomplete',
    'incomplete_expired',
    'trialing',
    'active',
    'past_due',
    'canceled',
    'unpaid',
    'paused'
  )),
  trial_used             INTEGER NOT NULL DEFAULT 0 CHECK (trial_used IN (0, 1)),
  current_period_end     TEXT CHECK (current_period_end IS NULL OR length(trim(current_period_end)) > 0),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

CREATE INDEX member_subscriptions_stripe_customer_id
  ON member_subscriptions (stripe_customer_id);

CREATE INDEX member_subscriptions_stripe_subscription_id
  ON member_subscriptions (stripe_subscription_id);
