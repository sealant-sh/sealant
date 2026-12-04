---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

sealant pins sealantd `0.21.0-next.239`, and a command over SSH keeps the end of its output when the
client pauses after the command exits.

- **`ssh host cmd` sends all of its output to a client that pauses near the end.** A command that
  finished while its client was paused, such as `ssh ws 'cat big.log' | less` left open, or a large
  output over a slow link, lost up to 128 KiB of the end and exited 1 with an error, though it
  succeeded. Now the rest arrives whenever the client reads again, and it exits with the command's
  own code.
- **A workspace terminal closes when the gateway connection that opened it goes.** A shell over SSH
  no longer keeps running in the workspace after the gateway restarts or loses its connection.
- **SFTP and session attachments that end by themselves free their resources at once,** and an
  attachment replaying a finished session that is then removed ends with an error instead of waiting
  forever.
