---
"@sealant/sdk": patch
---

Fix `@sealant/web` release builds invoking `@sentry/cli`'s named `SentryCli` export when uploading
browser source maps.
