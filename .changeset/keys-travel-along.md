---
"@laplace.live/login-sync": minor
---

send the client's `authKey` with `remove`, which a sync server in private mode now requires, and report a missing or wrong key there as `unauthorized`
