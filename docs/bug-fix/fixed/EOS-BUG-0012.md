# EOS-BUG-0012 - Review says the TikTok login is dead although a working one is stored

Status: Fixed
Severity: High
Area: Connections
Environment: DEV
Date reported: 2026-12-30
Date fixed: 2026-12-30 (needs the tiktok Lambda upload)
Date verified: not verified
Reported by: Claude, while checking the TikTok settings panel on Review

## Symptom

Review and Connections show "TikTok account unavailable: TikTok refresh failed: Refresh token is invalid or expired" while the
daily login check calls the same account fine. The TikTok settings panel cannot be filled in.

## Affected examples

Stashbox (@stashboxmusic). Any brand that reconnects and gets a new open_id would hit it.

## Root cause

Every TikTok login is one secret named after its open_id. All older logins stopped renewing on 2026-10-28/29. The likely cause is a
change of the TikTok app key that day (TikTok answered "Client key does not match authorization record"; the change itself is not
confirmed). A login made after that got a new open_id, so a second secret, and the old one stayed. Looking a login up by brand took the
first secret in the list, here the dead one. Scheduled posts look up by open_id and were not affected.
Disconnect had the same flaw: it stopped at the first secret, so the working login could stay active.

## Fix

By brand, the worker tries the newest connection first and moves to the next only when TikTok says a login is dead. Disconnect
revokes every stored login of the brand.

## Files changed

- `services/tiktok-lambda/index.mjs`
- `tests/tiktok-refresh.test.mjs`

## Commits / PRs

- PR from branch `claude/tiktok-newest-login`

## Verification

Unit tests. Not checked live yet: after the upload, open Review for Stashbox and see the TikTok settings form.
