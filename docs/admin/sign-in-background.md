# Sign-in page background (animated starfield)

The os.elettro.com sign-in is Amazon Cognito **managed login** (user pool `User pool - e4j1dk`, us-east-1). It cannot run our
own code, but its page background accepts an **SVG**, and an SVG can animate on its own. So the "flying through stars"
background is one file: `apps/web/public/branding/sign-in-starfield.svg` (about 120 KB), built by
`node scripts/sign-in-starfield.mjs` (seeded: re-running gives the same file; edit speed, star counts or colours at the top).

How it moves: four layers of stars zoom out from the centre on a 16-second loop, a quarter-loop apart, so one layer is always
arriving; a slow-turning layer of far stars and blue/violet nebula clouds sit behind. Cognito's SVG allow-list has no `<animate>`
and no `<use>`, so only `<animateTransform>` is used. The far-star twinkle is a CSS `<style>` block; if Cognito strips it,
nothing else changes. The centre is darkened so the sign-in box stays readable.

## Put it on the sign-in page (AWS console, by hand)

1. Cognito → User pools → **User pool - e4j1dk** → **Managed login** (left menu) → under **Styles**, open the style of the
   os.elettro.com app client → **Edit**.
2. **Page background** (Foundation → App style, or Components → Page background): tick **Show image**, choose
   **Add new asset**, upload `sign-in-starfield.svg` for dark mode (and light mode, or set Display mode to **Dark**).
3. Page background colour: `#060e20` (shows while the image loads).
4. **Save changes**, then open https://os.elettro.com and sign out to see it.

Not verified: that Cognito keeps the animation after upload (its SVG allow-list lists `animateTransform` and `style`, per
https://docs.aws.amazon.com/cognito/latest/developerguide/managed-login-brandingeditor.html), and how it looks on a phone.
To undo: untick **Show image** and save.
