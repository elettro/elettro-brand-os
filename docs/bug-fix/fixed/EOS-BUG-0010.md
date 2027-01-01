# EOS-BUG-0010 - Bluesky logins die every week or two while Connections still says Connected

Status: Fixed
Severity: High
Area: Publishing
Environment: DEV
Date reported: 2026-12-24
Date fixed: 2026-12-24 (live in DEV since 2026-12-24 15:06 UTC; all four Bluesky logins still working on 2027-01-01)
Date verified:
Reported by: Dean

## Symptom

Every Bluesky post of a brand fails with "No Bluesky account is connected for did:plc:…" while `/connections` shows
"Connected" and "168d left". The first failure of each outage reads "Refresh token replayed".

## Reproduction

Not reproducible on demand. The worker logged "Refresh token replayed" on 2026-11-08, 11-22, 11-25, 12-12 and 12-24 (none earlier in November).

## Affected examples

On 2026-12-24 the keep-alive listed all four accounts as "needs reconnect": Stashbox, SolarMeister (since 12-12 19:38 UTC),
Elettro, Neckermann Strom (since 12-24 13:23 UTC).

## Working comparison

Most ticks refresh and post normally. The failing ones refreshed successfully first: SolarMeister's countdown is exactly 180 days
after the minute of its "replayed" error, so the new date was saved in the tick that then failed.

## Root cause

Bluesky refresh tokens work once. The OAuth library re-reads the saved session for every request, and the worker's store read it
from Secrets Manager each time. A read just after the write can still return the old secret, so the library refreshed again with the
used token, and Bluesky then cancels the whole login. This is inferred from the log order, the matching countdown and the library
code; the lagging read itself was not captured in a log.

The Connections page only knows the saved date, and nothing told it a login had died.

Ruled out: overlapping runs (exactly 96 invocations a day, one EventBridge rule, each tick 2-9 s).

## Fix

`secretSessionStore` serves a session written in the last 5 minutes from memory. When a login dies its reconnect
date ends once, so the page shows "Expired: reconnect to keep posting". PR 507's daily login check reads through the same store.

## Files changed

- `services/bluesky-lambda/index.mjs`
- `tests/bluesky-worker.test.mjs`

## Commits / PRs

- PR from branch `fix/bluesky-token-replay`

## Verification

Two unit tests, failing without the fix. Live since 2026-12-24, all four brands reconnected and no dead Bluesky login up to 2027-01-01; full proof needs a few weeks
without "Refresh token replayed" in the log.

## Regression risk

A login reconnected on the website within 5 minutes of a refresh, on a warm Lambda, is picked up a few minutes late.

## Related bugs

None. X, Snapchat and TikTok also rotate refresh tokens; they were not checked for the same pattern.

## Future repair procedure

1. CloudWatch Logs Insights on `/aws/lambda/elettro-brand-os-dev-bluesky`: filter `replayed` and `keep-alive`.
2. "needs reconnect" for an account: Reconnect it on `/connections`; no code can revive a cancelled login.
3. "replayed" after this fix is live: look for a second reader of `elettro-brand-os-dev/bluesky/*` or overlapping invocations.

## Notes

Separate: Neckermann Strom's Bluesky videos fail with `unconfirmed_email` until that account's email is confirmed in Bluesky.
