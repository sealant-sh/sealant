---
---

Worker and database only, so no public package changes. A keep-fresh sweep no longer writes a
refreshed login's expiry back to the old one. A workspace stopped while its launch is still starting
no longer leaves a running container nobody records: the launch hands the container to the stop as
soon as it records it. A refreshed login that fails to reach a running workspace is tried 3 more
times, a few seconds apart, before that workspace is counted as missed.
