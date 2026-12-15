/** spicytrade owns this publication envelope; keep its producer copy byte-identical. */
export const BRIEF_ENVELOPE = {
  thesis: 4_096,
  trade: 80,
  horizon: 40,
  variant: 280,
  killSwitch: 280,
  links: 50,
  linkTitle: 200,
  linkSnippet: 500,
  recommendations: 10,
  model: 80,
  watching: 12,
  watchThesis: 360,
  watchTrigger: 200,
  reviewed: 50,
  reviewReason: 500,
} as const
