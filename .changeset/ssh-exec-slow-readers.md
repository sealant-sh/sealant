---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

sealant pins sealantd `0.21.0-next.237`, and `ssh host cmd` keeps up with a slow reader.

- **A command run over SSH without a terminal sends all of its output to a slow reader.**
  `ssh host cmd` and `ssh -T` now hold the command back while the reader catches up, on stdout and
  on stderr. Before, a reader more than 64 MiB behind lost the rest of the output. Every SSH channel
  is now paced this way: shells, commands, SFTP and forwarded ports.
- **A port forward through the API holds less memory while its reader waits.** sealantd's client
  keeps only the bytes of a partly read frame, not the whole read it came in.
