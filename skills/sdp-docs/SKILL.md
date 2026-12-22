---
name: sdp-docs
description: Answer questions and write code for Solana Developer Platform (SDP) from its public docs and OpenAPI contract. Use when building against the SDP REST API, or when asked how SDP environments, API keys, idempotency or transaction signing work.
---

# Solana Developer Platform docs

Read the published SDP docs before you answer or write code. This skill only reads: it never calls the SDP API or handles an API key, and the user runs every request with their own key.

## Where to read

Match the docs and API to the user's project. The installed copy links to production by default. For another deployment, read its `/SKILL.md` and follow its links throughout.

| Project | Docs index | OpenAPI |
| --- | --- | --- |
| Sandbox (devnet) | `https://platform-devnet.solana.com/docs.md` | `https://sdp-api-devnet.solana.com/openapi.json` |
| Production (mainnet-beta) | `https://platform.solana.com/docs.md` | `https://sdp-api.solana.com/openapi.json` |

- [Docs index](https://platform.solana.com/docs.md): every published page, with a line on each. Find the page for the task here.
- [llms.txt](https://platform.solana.com/docs/ai/llms.txt): the key pages and the API reference.
- Any docs page as Markdown: add `.md` to its URL, as in https://platform.solana.com/docs/developing-with-sdp/idempotency.md.
- [llms-full.txt](https://platform.solana.com/docs/ai/llms-full.txt): every page in one file.
- [OpenAPI](https://sdp-api.solana.com/openapi.json): every public route, field and error code. Take paths, fields and enum values from it, never from memory.

The sandbox can publish routes that production doesn't offer yet. Use only the pages and operations published by the user's deployment. Never infer them from SDP's source code.

## Grounding rules

1. **The project picks the network.** Use the API host and key for the same environment. A key belongs to one project and its format doesn't indicate the network. To go live, check the production spec and switch both the API URL and the key. [Environments](https://platform.solana.com/docs/developing-with-sdp.md)
2. **Keys hold explicit grants.** Every route performs one action, `module.verb`, and a key may call it only when it holds that action: there are no roles and no wildcards. `manage` and `execute` include the same module's `read`, and nothing else implies another action. A missing grant is `403 INSUFFICIENT_PERMISSIONS`, with `error.details.action` naming it. A key never administers keys, members, the organization or projects, and its wallet scope limits which custody wallets SDP signs with for it. [Manage API Keys](https://platform.solana.com/docs/developing-with-sdp/manage-api-keys.md), [Authentication](https://platform.solana.com/docs/developing-with-sdp/authentication.md)
3. **Send an `Idempotency-Key` on every mutation that accepts one.** Routes that move money require it (`400 IDEMPOTENCY_KEY_REQUIRED`). Make one key per logical operation, store it before the first send and reuse it on every retry; a new operation gets a new key. A different request under the same key is `422 IDEMPOTENCY_KEY_REUSED`, and `409 IDEMPOTENCY_KEY_IN_FLIGHT` means wait, then retry with the same key. To learn an outcome, read the resource with `GET`: never resend a request to find out. [Idempotency](https://platform.solana.com/docs/developing-with-sdp/idempotency.md)
4. **Check who signs.** Execute uses a custody wallet. SDP or the provider submits the transaction. For an unsigned transaction, follow the endpoint's signing and submission instructions. Sign the original message before its blockhash expires. If the outcome is uncertain, check the status before preparing a replacement. [Execution model](https://platform.solana.com/docs/developing-with-sdp.md)

## API basics

- Use `servers[0].url` from the target deployment's OpenAPI document. Send the matching key as `Authorization: Bearer <key>`.
- `Idempotent-Replayed: true` marks a saved or recovered answer. When present, `Retry-After` is a delay in seconds and `X-RateLimit-Reset` is a Unix timestamp in seconds.
- A success wraps its payload as `{ "data": ..., "meta": { "requestId": ... } }`, and an error is `{ "error": { "code": ..., "message": ... } }`. Branch on `error.code`, and quote `meta.requestId` when reporting a problem.
- Keep the key out of code, prompts and logs: read it from an environment variable such as `SDP_API_KEY`.
