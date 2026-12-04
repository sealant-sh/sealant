---
"@sealant/sdk": patch
"@sealant/api-contracts": patch
---

On the Docker runtime with per-workspace egress, traffic into a workspace no longer stops for about
a minute at a time. Before, a workspace never answered its host's ARP requests, so a few seconds
into a download or a model's reply stream the host stopped delivering to it until the workspace next
sent something. A first request after a minute idle could take 15 s or fail, and a stream that only
receives could go silent for minutes. The workspace and its Docker service are now created with
reverse-path filtering off, so they answer. Every address the guard refuses is still refused at
once. Workspaces created before the upgrade keep the old behaviour until they are created again.
