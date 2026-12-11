# EOS-BUG-0009 - Claude upload link lands on the dashboard instead of the Upload page

Status: Fixed
Severity: Medium
Area: Auth/Access
Environment: DEV
Date reported: 2026-12-11
Date fixed: 2026-12-11
Date verified:
Reported by: Dean

## Symptom

Dean asked for an upload link for a Stashbox video (`elettro_prepare_upload_page`). Opening the link showed the Stashbox dashboard, not the Upload page with the file slot.

## Reproduction

1. Open `https://develop.d2k28tehm1a8zw.amplifyapp.com/epe-upload#<anything>` in a browser signed in to os.elettro.com.
2. Expected: the Upload page for that link.
3. Actual: `https://os.elettro.com/` or `https://os.elettro.com/auth/error?reason=state` (reproduced in Chrome 2026-12-11).

## Working comparison

`https://os.elettro.com/epe-upload#<token>` opened the page normally when already signed in.

## Root cause

The link pointed at the legacy Amplify host, where no session cookie exists. The page's server guard redirected to sign-in on that host, its state cookie was set on the legacy host, Cognito returned to os.elettro.com (no state cookie there), and sign-in ended on the dashboard or a state error. Even on the right host, a server sign-in redirect drops the `#token` when the Cognito form is shown, and sign-in always returned to `/assets/add`.

## Fix

Links use `DEV_ORIGIN` (os.elettro.com); `/epe-upload` is no longer exempt from the legacy-host redirect (browsers keep the fragment over a 308). `/api/auth/login?next=/path` returns the owner to a plain same-site path. The upload page checks sign-in in the browser and keeps the token in sessionStorage across sign-in. The bare "Upload" menu item was removed.

## Files changed

- `apps/web/lib/ai-mcp-claude-upload.ts`, `apps/web/middleware.ts`, `apps/web/lib/cognito-auth.ts`
- `apps/web/app/api/auth/login/route.ts`, `apps/web/app/api/auth/callback/route.ts`
- `apps/web/app/epe-upload/layout.tsx`, `apps/web/app/epe-upload/page.tsx`, `apps/web/components/app-shell.tsx`

## Commits / PRs

- PR #481

## Verification

Not yet verified: open a fresh upload link after merge, signed in and signed out.

## Regression risk

Sign-in return path (only plain paths matching `^/[A-Za-z0-9_-/]*$` are honored; others fall back to the old default).

## Future repair procedure

If an upload link lands somewhere else: check the link's host is os.elettro.com, and that `/epe-upload` is not server-redirecting before the page script runs.
