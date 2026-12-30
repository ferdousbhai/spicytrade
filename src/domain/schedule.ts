/**
 * When watched positions are checked, in UTC: the evening after US filings have mostly landed,
 * before the open, and around the close, every day. The gaps are no shorter than the six hours a
 * stored SEC reading stays fresh, so each check can see new filings.
 */
export const POSITION_CHECK_CRON = '15 2,12,20 * * *'
