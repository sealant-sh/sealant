---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

A large file piped into a command over a workspace's SSH now arrives whole. Before, with a sealantd
from `0.21.0-next.232` on, piping more than about 8 MB (`ssh host 'tar -xzf -' < archive`,
`ssh host 'cat > file' < file`) could silently drop chunks from the middle of the stream, so the
command read a corrupt file. The SSH gateway now sends stdin on the command's own channel when
sealantd supports it, and otherwise waits for each batch of stdin to be taken before it reads more
from the client.
