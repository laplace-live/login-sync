---
"laplace-login-sync-server": minor
---

require the auth key on `/remove` in private mode, as the form field `auth`. The route used to skip it because deleting already takes the password, but its answers told a missing blob from a stored one, so anyone who knew a uuid could check whether a private server held its blob. Without the right key it now answers 403 `Unauthorized` whatever is stored, and a token's owner needs the key to delete their blob there. SDK clients need `@laplace.live/login-sync` 1.3.0, which sends the key; earlier versions report the refusal as `not_found` even when the blob is still there. Public servers are unchanged
