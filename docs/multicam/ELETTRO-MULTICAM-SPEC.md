# Elettro MultiCam — spec

Every phone in the room, one multi-cam video. Dean's concept (2026-11-01), first for Stashbox rehearsal sessions
(4-5 band phones plus the GoPro and the Sony), then generic for bands, speakers and live events.

## The loop

1. **Start** — the host (Dean, signed in) opens `/multicam`, picks the brand, taps *Start session*: where, date, optional
   title and song list. Elettro OS shows a QR code for `os.elettro.com/mc/<code>`. Only the host can open that page.
2. **Shoot** — every phone records the song in its own camera app (best quality; the camera roll is the safety copy).
   Fixed and roaming phones; partial shots count. Landscape, start before the count-in.
3. **Upload** — the band stops; everyone scans the QR (no login), types their name once (remembered on the phone),
   picks the song and their angle, picks the clip(s). Clips go straight to S3 in 16 MiB+ parts, three at a time, each part
   retried on weak signal; the screen is kept awake. The host page shows the angles arriving (refreshes every 5 s).
   **One file can cover several songs** (Dean, 2026-11-01): the phone picks *Several songs in one take*; those clips sit under a
   session-level "Several songs (long take)" entry, count toward every song's *Make it*, and Phase 3 cuts each song out of them by audio.
4. **Make it** — the host taps *Make it* on a song once at least one clip is in. A panel opens: a **style prompt** (free
   text up to 1,000 characters: look, transitions, effects, B-roll, who to feature; three idea buttons fill it in) and the
   **outputs** (16:9 full video on/off, 0-20 vertical shorts, stills on/off, quality `1080p` / `1080p+4k` / `4k`; defaults
   on, 3 shorts, 1080p). The panel starts from the song's last request, else the newest prompt in the session, so a set
   keeps one look. While the song is `requested` the host can change and resend it; once `rendering` or `done` it is locked.
   Stored on `MultiCamSong` as `makeStyle` and `makeOutputs` (JSONB) (added 2026-11-02). **Phase 1 records the request**;
   the automatic render is Phase 3, which reads the prompt and outputs. Until then the editor (Claude) pulls the clips
   (download links on the host page) and follows the prompt.
5. **Post** — Phase 4: outputs land in Elettro OS as Stashbox assets and draft posts in Review; nothing posts without approval.

Decisions (Dean, 2026-11-01): start at **1080p**, move to **4K30** if the wait is acceptable; band **stops and waits** after
each song; data in the **main Postgres** (own tables), reached only through a narrow MultiCam route; **host-held QR**
instead of band logins; S3 for raw clips and rendering, Dropbox + Elettro OS Assets for finished work.

## Phases

| Phase | What | Status |
|---|---|---|
| 1 Intake | Sessions, host QR, band upload page, host console, Make-it request, clip downloads | **this PR** |
| 2 Archive | Copy raw clips to Dropbox `brands/<brand>/videos/sessions/<YYMMDD>-<location>-<names>/<song>/` and register them as assets | next |
| 3 Auto-edit | Worker (Fargate + ffmpeg): normalize VFR, align every clip by audio to an anchor (full-length clip or board audio), drop bad clips, cut with Dean's camera rules, B-roll from the creative-assets library and brand folders, render 16:9, 9:16 shorts, stills; 1080p fast pass, 4K follow-up | later |
| 4 Deliver | Register outputs as brand assets, create draft posts in Review, link to the host's phone | later |

## Phase 1 design

- **Web** (`apps/web`): `/multicam` (owner only, in the left rail under Workspace), `/mc/[code]` (public, frameless, mobile).
  Server-side proxies `/api/multicam/host` (owner session, host ops, brands in `MULTICAM_BRANDS`) and
  `/api/multicam/band` (public, same-origin, band ops only, field allow-list). The browser never sees the connect key.
- **dev-api**: one route `POST /multicam` (`multicam.mjs`), gated by the connect key like every route. `op` selects:
  host ops `create-session, list-sessions, get-session, add-song, end-session, reopen-session, request-make, clip-download`
  (always scoped to the brand passed by the host proxy); band ops `join, band-add-song, start-upload, complete-upload,
  abort-upload` (every one checks the session code: exists, `open`, not past `expiresAt`). The band never receives the code,
  brand ids or other sessions.
- **Session code** (since 2026-12-11, Dean): 6 digits, unique, expires with the session (18 h by default). Phones type it
  on `os.elettro.com/mc` (or in the Stashbox app's "Scan the band's QR code" box), or scan the host's QR, which opens
  `/mc/<code>`. Six digits are guessable, so the dev-api counts wrong codes per caller (`MultiCamCodeMiss`: a hash of
  the phone's IP, which the web proxies pass as `clientIp`, else the app user) and after 10 misses in 10 minutes refuses
  every code from that caller until the window ends. Sessions made before 2026-12-11 had a 10-character code
  (31-letter alphabet without 0/O/1/I/L); IAM-only `recode-multicam-sessions-20261211` (dry run unless `mode:"apply"`)
  gives each of them a new 6-digit code (Dean: every session uses 6 digits). `normalizeCode` still accepts the old form.
- **Tables** (created by IAM-only `setup-multicam-tables-20261101`, dry run unless `mode:"apply"`): `MultiCamSession`
  (brand, code, location, date, status, expiresAt), `MultiCamSong` (title, slug, status `collecting|requested|rendering|done`, `makeStyle`, `makeOutputs`),
  `MultiCamClip` (contributor, angle, kind video/audio, filename, size, part plan, bucket, key, uploadId, status
  `uploading|uploaded|aborted`).
- **Storage**: bucket `MULTICAM_BUCKET`, falling back to `ASSET_UPLOAD_BUCKET` (`elettro-brand-os-dev-assets`), prefix
  `multicam/<brand>/<YYMMDD>-<location>-<id8>/<song>/`. File names `261108_studio-one_simple-twist_michael_drums_ab12cd.mp4`.
  Limits: 20 GiB per clip, 500 clips and 60 songs per session; video `mp4 mov m4v webm 3gp mkv`, audio `wav m4a mp3 aac aif aiff flac`
  (board audio can be the anchor).
- **Not in Phase 1**: resuming an upload after the page is closed (a failed clip is retried from the start with *Try again*),
  client (non-owner) hosts, the edit itself.

AWS steps: `docs/admin/multicam-setup.md`.

## Stashbox app filming (2026-12-03)

Dean's call: MultiCam goes into the **Stashbox Radio app** (Capacitor, `mobile/` in elettro/stashbox) as a **public** feature.
Any signed-in Stashbox listener can turn their phone into a camera. Random clips are fine; the host hides what doesn't fit.

- **On/off in the app (2026-12-10).** The app shows the "Film the show" section only while at least one show is public
  (open, or taking late clips). It asks the signed-out op `app-config` when it opens and on the Shows tab (cached 30 s),
  so the *Public in the Stashbox app* checkbox is the switch; no app update and no separate setting.
- **Public sessions.** The host ticks *Public in the Stashbox app* on `/multicam`. The show is then listed in the app.
  A private session can still be joined from the app by scanning its QR (the app sends the code, like the band page).
- **Shoot live.** The host taps **▶ Start song** on a song. Every phone with the app's camera open polls `app-live`
  (about once a second; the web proxy answers from a 1 s cache) and gets `{songId, startAt}` in server time plus
  `serverTime`, so each phone corrects its own clock, counts down (5 s default, 3-15) and starts recording together.
  **■ Stop** clears the cue and the phones stop. A cue nobody stopped lapses after 20 minutes. The exact sync is still
  done in the edit by audio (Phase 3); the cue only gets everyone rolling within about a second.
- **Upload after.** Public sessions keep taking app clips for `lateDays` after the live window ends (default 14, 0-60),
  stored as `uploadsUntil`. People pick the song (or *Several songs*) and send clips from their camera roll.
- **Uploads.** One presigned **PUT** per clip (video only, up to 5 GB; S3's single-PUT limit) so the phone's native
  background uploader (iOS background `URLSession`) can carry it while the phone is locked or the app is closed.
  A failed clip asks for a fresh URL (`app-retry-upload`) and sends again; `app-complete-upload` checks the size with HeadObject.
  Up to 40 clips per person per show.
- **Who sees what.** Clips go only to the host. A user sees only their own uploads (`app-my-clips`); nothing one user
  films is shown to another, which keeps Apple's user-generated-content rules (1.2) mostly out of play. The app shows a
  consent line before the first upload (the footage may be used in Stashbox videos).
- **Moderation.** Host *Hide* takes a clip out of Make it; *Block user* hides every clip from that account in every
  session and refuses its uploads (`MultiCamBlockedUser`). Hidden clips still show as sent to their owner.
- **Identity.** `/api/multicam/app` checks the Stashbox Cognito **access token** (pool `us-east-1_WVKcj6G77`, app client
  `5md8r5578qagt6cu83c6i3tgtg`, both public at the Stashbox API's `/radio/auth/config`; override with
  `STASHBOX_COGNITO_POOL_ID` / `STASHBOX_COGNITO_CLIENT_ID`) and passes only `sub` as `appUser`. The brand is pinned to
  `MULTICAM_APP_BRAND` (default `stashbox`). CORS allows the Capacitor web views (`capacitor://localhost`, `https://localhost`).
- **New columns** (`setup-multicam-tables-20261101` adds them): `MultiCamSession.public`, `uploadsUntil`, `liveSongId`,
  `liveStartAt`; `MultiCamClip.appUser`, `source` (`band`/`app`), `hidden`, `recordedLive`; table `MultiCamBlockedUser`.
