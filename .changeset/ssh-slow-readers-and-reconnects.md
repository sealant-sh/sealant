---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

sealant pins sealantd `0.21.0-next.235`, and a workspace's SSH and attach streams keep up with slow
readers and dropped connections.

- **A slow reader gets all of a large download.** An interactive shell, `ssh -t host cmd`, SFTP and
  a forwarded port through SSH, and a session's attach socket and a legacy port forward through the
  API, now hold the workspace back while the reader catches up. Before, a reader more than 64 MiB
  behind lost the rest of its output. `ssh host cmd` without a terminal is still cut off past 64
  MiB.
- **A quick `ssh -t host cmd` shows all of its output.** What the command printed before the gateway
  attached to its terminal used to be lost.
- **`ssh -t` uses the client's terminal type.** The `TERM` the client's terminal request names
  becomes the session's, unless the client sent `TERM` itself, as sshd does. Before, the session got
  the workspace's default.
- **A kept-open SSH connection survives a dropped link to the workspace.** On an OpenSSH
  ControlMaster or VS Code connection, a channel that could not reach the workspace, or a link to it
  that dropped, used to make every later channel fail until the connection was opened again. The
  next channel now reconnects.
- **Connections that read no events are sent none.** The SSH gateway and the API's attach, forward
  and pooled connections no longer receive every process event in the workspace.
