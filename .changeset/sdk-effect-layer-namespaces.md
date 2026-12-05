---
"@sealant/sdk": minor
"@sealant/api-contracts": minor
---

`@sealant/sdk/effect`: the layers of `SealantConfig` and `SealantApiClient` move off the tags into
namespaces, like every other service's layers (`WorkspacesLayer`, `RunsLayer`, …). Rename:

- `SealantConfig.layer(options)` → `SealantConfigLayer.layer(options)`
- `SealantConfig.layerConfig(config)` → `SealantConfigLayer.layerConfig(config)`
- `SealantConfig.layerFromEnv` → `SealantConfigLayer.layerFromEnv`
- `SealantApiClient.layer` → `SealantApiClientLayer.layer`
- `sealantApiClientLayer(config)` → `SealantApiClientLayer.layerFromInternalConfig(config)`

The tags themselves (`SealantConfig`, `SealantApiClient`) and every other export are unchanged.
