---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

A workspace's SSH now behaves like sshd in five places, and sealant pins sealantd `0.21.0-next.234`.

- **A slow SSH client no longer grows the gateway.** Output goes to an SSH client only as fast as it
  takes it. Before, a slow download or port forward made the shared gateway hold everything the
  workspace sent until it ran out of memory. A client that falls more than 64 MiB behind is now told
  on stderr that its output was cut off, and gets no exit code.
- **Closing a terminal ends its shell, and closing a channel stops its command.** Before, the shell
  and its children kept running until the whole SSH connection closed, and on a shared connection
  (an OpenSSH ControlMaster, VS Code) a closed `ssh host cmd` left its command running.
- **stderr arrives on stderr.** `ssh host 'cmd'` used to mix the command's stderr into its stdout.
  It now stays apart on a sealantd that supports it (`0.21.0-next.234` on).
- **`ssh -t host cmd` gets a terminal.** The command used to run on pipes even when the client asked
  for a terminal, so `ssh -t host vim` or `ssh -t host top` did not work.
- **A session that cannot start says why** on stderr, instead of exiting 1 with no message.

When the gateway stops for a deploy, it now waits for each closed connection's run to be marked
completed, retrying a call the API did not take, so a deploy no longer leaves SSH runs reading
"running".
