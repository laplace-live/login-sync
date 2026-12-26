---
"laplace-login-sync-server": patch
---

stop trimming the password on `POST /get/:uuid`. PROTOCOL.md uses a password exactly as given, so a correct one that starts or ends with whitespace was refused there with `Invalid credentials` while it worked everywhere else. A caller that adds whitespace of its own, such as a trailing newline, is now refused there, as it already was on `/remove`
