---
"@sealant/sdk": patch
---

`Sessions.attach` fails `output` with reason `overflow` when the chunk naming output skipped just
before `end` finds the queue full, instead of dropping it, so a reader never misses a gap. `output`
also holds at most 64 MiB unread as well as 8192 records, so a reader that stops reading a session
writing 64 KiB at a time fails at 64 MiB rather than holding 512 MiB.
