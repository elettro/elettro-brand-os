# Elettro OS Bug Index

Newest first. Records live in `open/` and `fixed/`; the machine-readable copy is `bugs.json`.

| ID | Title | Area | Severity | Status | Verified |
|---|---|---|---|---|---|
| [EOS-BUG-0012](fixed/EOS-BUG-0012.md) | Review says the TikTok login is dead although a working one is stored | Connections | High | Fixed | No (needs the tiktok Lambda upload) |
| [EOS-BUG-0011](fixed/EOS-BUG-0011.md) | Pinterest carousels fail when their images have different shapes | Publishing | Medium | Fixed | Yes (2026-12-25) |
| [EOS-BUG-0010](fixed/EOS-BUG-0010.md) | Bluesky logins die every week or two while Connections still says Connected | Publishing | High | Fixed | No (live 2026-12-24; needs reconnects) |
| [EOS-BUG-0009](fixed/EOS-BUG-0009.md) | Claude upload link lands on the dashboard instead of the Upload page | Auth/Access | Medium | Fixed | No |
| [EOS-BUG-0008](fixed/EOS-BUG-0008.md) | Product carousels mixed other products' images | Review/Planner | Medium | Fixed | No |
| [EOS-BUG-0007](fixed/EOS-BUG-0007.md) | Amplify web build fails on a type error; nothing deploys (os.elettro.com/bugs is 404) | API/Infra | High | Fixed | No |
| [EOS-BUG-0006](fixed/EOS-BUG-0006.md) | elettro.com/scroll freezes or "dies at #N" mid-session | Scroll Remote | High | Fixed | No |
| [EOS-BUG-0005](fixed/EOS-BUG-0005.md) | dev-api build fails again: gmb-planner.mjs missing from the zip list, and the guard test could not see it | API/Infra | Medium | Fixed | No |
| [EOS-BUG-0004](fixed/EOS-BUG-0004.md) | Holidays page keeps showing every brand after picking one in the header dropdown | Review/Planner | Medium | Fixed | No |
| [EOS-BUG-0003](fixed/EOS-BUG-0003.md) | dev-api build fails: new module missing from the zip file list (Bluesky) | API/Infra | Medium | Fixed | No (needs CI run on develop) |
| [EOS-BUG-0002](fixed/EOS-BUG-0002.md) | No "Disconnect successful" confirmation next to the button | Connections | Low | Fixed | No |
| [EOS-BUG-0001](fixed/EOS-BUG-0001.md) | Disconnect button failed with HTTP 404 (then 500) on every network | Connections | High | Fixed | No (route returns 401 keyless; UI click not confirmed) |

## Next ID

EOS-BUG-0013
