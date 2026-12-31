# Moving secrets from Secrets Manager to Parameter Store

Why: Secrets Manager costs $0.40 a month per secret (about 70 of them) plus requests; standard Parameter Store SecureStrings are free.
Code: `services/shared/secret-store.mjs` (copied into every Lambda and the web app). Scripts: `scripts/secret-store-setup.sh`, `scripts/secret-store-copy.sh`.

## The switch
Parameter `/elettro-brand-os-dev/_store`, JSON, re-read every minute. No deploy is needed to move or go back.

| Mode | Reads | Writes |
|---|---|---|
| `sm` (default) | Secrets Manager | Secrets Manager |
| `both` | Parameter Store | both |
| `ps` | Parameter Store | Parameter Store |

A key is a network (`mastodon`; covers its logins and its app key), `google`, `dropbox`, `rds`, or one full name
(`mastodon/<id>@mastodon.social`), which wins over the network. YouTube and Google Business logins are `youtube` and `gmb`; their app key is `google`.
In Parameter Store, `@` in a name is written `_at_`.

In `both`, app keys, `dropbox` and `rds` fall back to Secrets Manager when Parameter Store has a problem. Logins do not: an older copy of a
login that renews itself is dead, and using it can end the good one.

## First-time setup (before the code that uses it is deployed)
1. `bash scripts/secret-store-setup.sh <helper zip>`: read/write permissions per role, the helper Lambda, the dev-api's right to call it.
2. dev-api: add env `SECRET_STORE_FUNCTION=elettro-brand-os-dev-secret-store`. `update-function-configuration` replaces ALL variables, so use the console, or read, add and write back.
3. Deploy dev-api, the 12 workers, dropbox-sync and dropbox-upload. Merging deploys the website, so step 1 must come before the merge.

## Moving a network
1. If its logins renew themselves (Threads, LinkedIn, Pinterest, TikTok, Snapchat, X, Bluesky): `aws events disable-rule` for its tick, and wait for a running tick to end.
2. `secret-store-copy.sh copy <network>/ <network>-oauth`; every line must say `same`.
3. `secret-store-copy.sh mode <network> both`; wait 90 seconds.
4. `secret-store-copy.sh check <network>/`; copy again only what is DIFFERENT and only if nothing has renewed since. `aws events enable-rule`.
5. Look at the worker's next tick, then `check` again: a renewed login must be `same` in both places.

Do not reconnect a network on /connections between steps 2 and 3.

## Going back
`secret-store-copy.sh check <network>/`, then `back` for anything DIFFERENT, then `mode <network> sm`.
`SECRET_MIRROR_FAILED` in a worker's log means the Secrets Manager copy fell behind; run `back` for that name.

## Retiring the old copies
Only with Dean's separate go, after two quiet weeks: `mode <network> ps`, then schedule deletion with a 30-day recovery window.
The savings start only then. `rds` can move only if the dev-api can reach the helper; the paid Secrets Manager endpoint can go only when every key is `ps`.
