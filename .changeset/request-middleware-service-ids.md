---
"@sealant/api-contracts": patch
---

The `RequestBudget` and `RequestRefusal` middleware tags now carry their full module path in their
service ids (`@sealant/api-contracts/core-api/budgets/RequestBudget` and
`@sealant/api-contracts/core-api/request-refusal/RequestRefusal`). Their errors, and what the SDK
decodes, are unchanged. Code that looks either tag up by its old string id must use the new one.
