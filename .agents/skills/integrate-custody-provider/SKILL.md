---
name: integrate-custody-provider
description: Understand SDP's custody client (provider definitions, call wrapper, statuses, the API waist) and add a custody provider that signs directly or proposes. Covers @sdp/custody, @sdp/types status sets, and the sdp-api custody runtime targets.
disable-model-invocation: true
---

# Integrate a custody provider

A custody provider holds a wallet's key and signs for it. Its code spans three places:

- `packages/sdp-custody`: the provider definition (requests and answers in the provider's words) and the client that wraps it.
- `packages/sdp-types`: provider ids, capabilities, catalog, proposal phases, and each provider's status words.
- `apps/sdp-api`: credentials, senders, admission, and the waist every money flow goes through (`services/custody/signing/`).

Read `docs/decisions/0007-money-admission.md` first. Signatures and provider-built transfers are admitted only inside the custody waist.

## 1. What the custody client is

A provider is a `CustodyProviderDefinition` in `packages/sdp-custody/src/provider.ts`: stateless handlers that build requests and read answers. A handler never sees auth or a host. It calls `send`, and the `Sender` the app supplies adds both.

```ts
  getWallet(send: Send, walletId: string): Promise<{ address: Address }>;
  /** The account a proposing provider binds each proposal to. */
  account?: ProviderAccount<unknown>;
  /** Direct Signing. */
  sign?(send: Send, request: SignRequest): Promise<SignResult>;
  /** Custody Proposal, sign-only. */
  proposal?: {
    create(send: Send, request: CreateProposalRequest): Promise<Proposal>;
```

The interface goes on with `proposal.read`, `proposal.status` and `proposal.cancel`, then `transfer` (`create`, `read`, `cancel`, `asset`, `destination`), `createWallet`, `vaults`, `credential` and `policy`. Every member but `id`, `walletIdPrefix` and `getWallet` is optional.

`createCustodyClient(provider, sender, hooks)` in `packages/sdp-custody/src/client.ts` binds a definition to a sender and `CustodyClientHooks` (`admit`, `onCall`). Every handler runs through one internal `call()`. It does four things:

| Step | What it does |
|---|---|
| Admission | `ASKS_ADMISSION` marks `wallet.sign`, `proposal.create` and `transfer.create`. For those, `hooks.admit()` runs first and throws to refuse. A refusal is not timed and not recorded. |
| Deadline | Each request `send` makes gets its own `PROVIDER_REQUEST_TIMEOUT_MS` (10 s) bound, raced as well as signalled. A request that gets no answer becomes `ProviderCallError("no_answer")`. |
| Record | `hooks.onCall` gets one `ProviderCallRecord` per call: provider, operation, duration, and the verdict or the failure cause. |
| Signature check | A `signed` result is returned only if `isSignatureOver` verifies it against the wallet address and the transaction the caller named. Otherwise it throws `invalid_signature`. |

HTTP answers become errors inside the handler. `parseAnswer` and `unexpectedAnswer` in `outcome.ts` map a status to a `ProviderCallFailure` (`credential`, `rate_limited`, `rejected`, `conflict`, `provider_fault`, `unreadable_answer`). `PROVIDER_CALL_FAILURES` says what each one settled. `refused` means nothing started. `unknown` means the provider may have acted, so the caller looks the request up by its own id and never sends it again.

A capability exists when its handler is present. A provider that cannot do something leaves the handler out. Money moves one of three ways:

| Handler | Name | What happens |
|---|---|---|
| `sign` | Direct Signing | One request, answered with `SignResult`: `signed` with a signature, or `failed`. |
| `proposal` | sign-only Custody Proposal | SDP builds the transaction. The provider holds it until its approvers decide. SDP reads it until it is `signed`, `failed` or `cancelled`. |
| `transfer` | provider-built transfer | The provider builds, signs and broadcasts the transfer itself. SDP reads it until it is `completed`, `failed` or `cancelled`. |

`proposesInsteadOfSigning(provider)` is true when the definition has no `sign` and has `proposal` or `transfer`. In the API, `isProposingTarget` (`custody-runtime-target.ts`) applies it only to Connection (BYOK) wallets. A Managed wallet always gets a signer. If its provider has only `proposal`, `signWithWallet` creates the proposal and waits for it inside the request.

Providers without a definition (`coinbase_cdp`, `para`, `turnkey`, `dfns`, `ibm_haven`, `utila`) are `KeychainCustodyProvider`s. They sign through keychain adapters (`provider-adapter-factory.ts`) and create wallets through `createKeychainWallet` in `providers/keychain-wallets.ts`. `hasCustodyDefinition` picks the path.

## 2. Statuses

A handler returns SDP's phase, never a bare provider word. The phases per kind come from `CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND` in `packages/sdp-types/src/custody-proposals.ts`:

```ts
export const CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND = {
  transfer: ["pending", "executing", "completed", "failed", "cancelled"],
  sign_only: ["pending", "executing", "signed", "failed", "cancelled"],
} as const satisfies Record<
  CustodyProposalKind,
  readonly (typeof CUSTODY_PROPOSAL_OBSERVED_PHASES)[number][]
>;
```

| Phase | Kind | Meaning |
|---|---|---|
| `pending` | both | Open at the provider. A cancel can still stop it. |
| `executing` | both | Open, past the point where a cancel is known to stop it. |
| `signed` | sign_only | The provider signed. Carries the signature, checked by the client. |
| `completed` | transfer | The provider reports it settled under a transaction signature (`TransferSettlement`). |
| `failed` | both | Ended without a result. Carries a `CustodySigningFailureReason`: `policy`, `blocked`, `approver` or `provider`. |
| `cancelled` | both | The provider confirms it is cancelled. |

The `Proposal`, `SignResult` and `Transfer` unions in `packages/sdp-custody/src/outcome.ts` carry these phases plus `providerStatus`, the provider's own word, kept for logs and records.

The proposal ledger adds its own stages on top. `CUSTODY_PROPOSAL_PROVIDER_PHASES` adds `unsent`, `submitting`, `absent`, `not_sent` and `never_accepted` around the observed phases. `CUSTODY_PROPOSAL_AUTHORIZATION_STATES` holds SDP's own authority and cancel progress. The transition tables are `CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND` and `CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS`, applied by `transitionCustodyProposal`. `CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES` classifies each phase. Read it through `isTerminalCustodyProposalPhase`, `isCancellableCustodyProposalPhase`, `canCancelCustodySigningProposal` and `canCancelCustodyTransferProposal`.

The rule for provider status words:

- They are read once, inside the provider's package code, against status sets in `packages/sdp-types/src/<provider>.ts`. For Fireblocks that is `FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES`, `FIREBLOCKS_FAILED_TRANSACTION_STATUSES`, `FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES` and `FIREBLOCKS_BROADCAST_STATUSES`, with their `isFireblocks…` predicates.
- One translator per kind serves every handler that reads that kind. `fireblocksProposal` (`providers/fireblocks/status.ts`) serves `proposal.create`, `proposal.read` and `proposal.status`. `fireblocksTransfer` serves `transfer.create` and `transfer.read`.
- A word that is not a known verdict maps to `pending` only if it is in the cancellable set. Anything else, an unknown word included, maps to `executing`, never `pending`. So an unknown word never ends a request and never authorizes a cancel.
- An answer that names another request, or a sign-only request the provider went on to broadcast, throws `ProviderCallError("conflict")`.
- App code branches only on `phase`, with an exhaustive `switch` and a `never` default. See `observation` in `admitted-transaction-proposer.ts`.

A direct signer has almost no words to read. Privy's only one is the `policy_violation` refusal code, read in `providers/privy/status.ts`.

## 3. Using it from app code

App code never calls `createCustodyClient`. It builds `new CustodyRuntimeTargets(db, env)` and passes one `CustodyWalletRef` (`organizationId`, `projectId`, `custodyWalletId`, the custody-wallet row id) to the method it needs:

| Method | Returns | Use |
|---|---|---|
| `signer(wallet, movement)` | Kit `TransactionSigner` | SDP builds the transaction. Admission runs before every signature. |
| `transferHandle(wallet, movement)` | `{ kind: "signer" }` or `{ kind: "transfer_proposer", proposer }` | Payments. The proposer has `prepare`, `propose` and `checkDestination`. |
| `transactionHandle(wallet, movement)` | `{ kind: "signer" }` or `{ kind: "transaction_proposer", proposer }` | Earn only (`WaistMovement<"earn">`). Sign-only proposals with `prepare`, `propose`, `read`, `cancel` and `admit`. |
| `proposalReader(wallet, binding)` | `CustodyProposalReader` | Reads a recorded transfer. |
| `proposalRecovery(wallet, binding, movement)` | `CustodyProposalRecovery` | Read, admit, prepare and cancel. Refuses unless the database identity is the `cron:reconcile-custody-proposals` worker. |
| `proposalCanceller(wallet, binding)` | `CustodyProposalCanceller` | Read, prepare and cancel a recorded transfer. |
| `proposalObserver(wallet, binding)` | `SigningProposalObserver` | Status, prepare and cancel for a recorded sign-only proposal. |

Branch on the handle's `kind` with an exhaustive `switch`, as `resolveTransferProposal` in `routes/payments/transfers/handlers.ts` does.

- **Admission happens immediately before a create.** `admitWalletRecord` returns a live decision. The signer runs it through `admissionCheck` before each signature. The proposers run `decide()` and re-load the wallet's live access in `propose`, then build the client with a no-op `admit`, because they have just decided.
- **Reads and cancels never create.** Their clients pass `neverCreates` as `admit`, so a create through them throws. Reader, canceller and observer skip admission and runtime availability on purpose: a transfer the provider accepted must stay readable and cancellable. The live Connection must still match the recorded binding before any credential is decrypted.
- **API-side caches are keyed by credential version.** `createProviderReadCache` (`provider-read-cache.ts`) caches reads that move nothing. `connectionTransferAsset` keeps answers 5 minutes and `connectionDestinationState` 30 seconds. Both key on `connectionId:providerCredentialId:credentialVersion`, so a rotated credential never reuses an old answer. A failed read is never kept.
- **The value-movement guard.** `node scripts/check-value-movement.mjs` (`pnpm check:value-movement`) pins every constructor that can sign or start work to the files that use it today. These include `createCustodyClient`, `custodyClient`, `transfersOf`, `connectionProposals`, `signWithWallet`, `createCustodySender` and each provider's sender. A reference from any other file fails. An allowlisted file that stops using a constructor also fails, so allowlists only shrink. Adding a file to a list is a security-reviewed change.

## 4. Adding a provider

### (a) A provider that signs directly

1. **Id.** Add it to `CUSTODY_PROVIDERS` in `packages/sdp-types/src/custody.ts`, then fill `CUSTODY_PROVIDER_CAPABILITIES` and `CUSTODY_PROVIDER_CATALOG_BY_ID`. For BYOK, add it to `BYOK_CUSTODY_PROVIDERS`. If the id was a keychain provider, its entries in `keychainWalletCreates` and `providerAdapterFactories` go, because both are typed over `KeychainCustodyProvider`.
2. **Cluster config.** Add its `origin` per cluster to `CustodyClusterConfig` and `CUSTODY_CLUSTER_CONFIG` (`packages/sdp-custody/src/cluster-config.ts`). If the provider names assets or networks per cluster, add those fields too, as the `nativeAsset` field on `fireblocks` and the `network` field on `dfns` do. Read them with `custodyClusterConfig()`, never from env.
3. **API module.** In `packages/sdp-custody/src/providers/<id>/api.ts`, add paths, body builders and zod schemas of only the fields you read.
4. **Definition.** In `providers/<id>/definition.ts`, export an object `as const satisfies CustodyProviderDefinition`. Give it `id`, `walletIdPrefix`, `getWallet`, `sign`, and `createWallet`, `credential.check` and `policy.read` where the provider supports them. `privyProvider` is the reference. Read answers with `parseAnswer`. A refusal the provider explains is a `failed` result, not a throw.
5. **Wallet id prefix.** Set `walletIdPrefix`, for example `privy_` or `fb_`. The client strips it before a handler sees the id and adds it to a created wallet's id.
6. **Sender and credential shape.** In `providers/<id>/sender.ts`, export a `<Id>Credential` interface and `create<Id>Sender` built on `createHttpSender`. Add a `./providers/<id>/sender` export in `packages/sdp-custody/package.json`. In `apps/sdp-api/src/services/custody/signing/custody-sender.ts`, add a `CustodySenderCredential` arm and a `createCustodySender` case.
7. **Registry line.** Add it to `CUSTODY_PROVIDER_DEFINITIONS` in `client.ts`:

   ```ts
   } as const satisfies { [Id in CustodyProvider]?: CustodyProviderDefinition & { id: Id } };
   ```

8. **Managed and BYOK wiring.** For Managed, add a `managed<Id>Credential` and a `managedSenderCredential` case in `provider-config.ts`, and a `walletSignerFactories` entry in `provider-adapter-factory.ts` (typed over `DefinedCustodyProvider`). For BYOK, extend `byokRegistrationSchema`, `byokCredentialAuthenticationSchema` and `credentialPayload` in `services/custody/byok-credential.ts`. `credentialPayload` chooses a schema with a two-way ternary today, so make it a `switch`.
9. **Value-movement guard.** Add `create<Id>Sender` to the `custody-provider-sender` symbols in `scripts/check-value-movement.mjs`. Its allowlist stays `custody-sender.ts`.
10. **Tests.** The `test-writer` agent writes them. Ask for `definition.test.ts` and `status.test.ts` beside the provider, as `providers/fireblocks/` has: every handler's request, every answer status, the refusal shape, a malformed body, and a signature over the wrong bytes.

### (b) A provider that proposes

Do steps 1–10, with these changes:

1. **Leave out `sign`.** Fill `proposal` (sign-only), `transfer` (provider-built), or both. `fireblocksProvider` is the reference.
2. **Account rules.** Set `account: ProviderAccount<…>` with `schema`, `fromWallet(walletId)` (the stored id, prefix included, or null) and `matches(bound, live)`. `custodyAccountOf` reads it without a credential, so a binding is checked before any secret is decrypted.
3. **Creates are idempotent.** Send `externalId` as the provider's external id and as `idempotencyKey`, so an unanswered create can be found by `{ by: "external_id" }`.
4. **Reads check identity.** `read` and `status` return null when the provider holds nothing under the ref. They throw `conflict` when the answer is for another wallet, asset or operation (see `isRequestOf`). `cancel` returns whether the provider took the request, which is not proof the request is cancelled.
5. **Status sets in `@sdp/types`.** Add `packages/sdp-types/src/<id>.ts` with the provider's cancellable, failed and cancelled words and their predicates, plus a `./<id>` export in `packages/sdp-types/package.json`. Write one translator per kind in `providers/<id>/status.ts` that follows section 2.
6. **Transfers.** `asset({ mint })` returns the provider's asset for a mint on the current cluster, or null when it has none or several. `destination` reads whether the provider already accepts an address. Neither moves anything.
7. **BYOK is required.** Only Connection wallets propose (`isProposingTarget`). A Managed wallet of the same provider signs through `signWithWallet`, which needs `proposal`. A provider with only `transfer` cannot sign a Managed wallet.
8. **Proposing path in the API.** It still names Fireblocks in the places below.

**Places in apps/sdp-api that still name a provider on the proposing path**

| Path:line | What to change for a new provider |
|---|---|
| `services/custody/signing/admitted-transfer-proposer.ts:93`, `:298` | The `provider` field of `CustodyTransferProposer` is the literal `"fireblocks"`. Widen it. |
| `services/custody/signing/admitted-transfer-proposer.ts:181`–`199` | The v1 binding records the account as `{ vaultAccountId }` (`v1VaultAccountId`, `isV1BoundAccount`). Record the new provider's account shape. |
| `services/custody/signing/admitted-transfer-proposer.ts:207`, `:258` | `isFireblocksNativeAsset` checks the Connection's asset. Use the new provider's cluster asset. |
| `services/custody/signing/admitted-transfer-proposer.ts:260` | `isFireblocksPaymentMint` limits tokens to SOL and USDC. Give the new provider its own token rule. |
| `services/custody/signing/admitted-transaction-proposer.ts:43`, `:162` | `fireblocksProposals` is the default `proposalsFor`. Choose by provider. |
| `services/custody/signing/admitted-transaction-proposer.ts:49`, `:176`, `:182` | Provider literal, and the binding's `provider`, which `operationProposalBindingSchema` pins to `"fireblocks"` (`packages/sdp-types/src/operations.ts:165`). |
| `services/custody/signing/admitted-transaction-proposer.ts:90`–`91` | `isFireblocksNativeAsset` on access and binding. |
| `services/custody/signing/custody-runtime-target.ts:1047` | `loadProposalAccess` refuses any credential whose provider is not `"fireblocks"`, and builds the Fireblocks credential fields. |
| `services/custody/signing/custody-runtime-target.ts:1237` | Only a Fireblocks Connection signer gets proposal tracking (`trackFireblocksProposals`). |
| `custody-runtime-target.ts:755`, `:839`, `:863`, `:941`, `:958`, `:1043`, `:1048`; `admitted-transfer-proposer.ts:209`, `:259`, `:261`, `:268`, `:302`, `:331`, `:416`; `signing-proposal-observer.ts:38` | Error messages name Fireblocks. Make them provider-neutral or per provider. |
| `routes/payments/transfers/handlers.ts:277`–`289` | `fireblocksTransferProposal` writes `provider: "fireblocks"` and parses `fireblocksProposalBindingSchema`. |
| `routes/payments/transfers/handlers.ts:1246`, `:1266`, `:1271`, `:1290`–`1298`, `:1339`–`1341` | The prepared intent travels as `fireblocks`. It feeds the `fireblocksTransfer` key of `providerData`, the binding and the fee choice, and gates the direct-payment and SOL-rent rules. |
| `routes/payments/transfers/handlers.ts:1824`, `:1862` | Status refresh goes through `isFireblocksTransfer` and `refreshFireblocksTransfer`. |

## 5. Checks before a PR

- `verify-changed <base>`: biome on changed files plus the full typecheck. Without it, run `pnpm --filter @sdp/custody typecheck`, `pnpm --filter @sdp/types typecheck` and `pnpm --filter @sdp/api typecheck`.
- `node scripts/check-value-movement.mjs`. It must pass with no allowlist growth beyond the new sender symbol.
- Docs. Record the provider's quirks (status words, idempotency, rate limits, sandbox host) in an ops page like `docs/ops/fireblocks-byok.md`. Update the customer guide under `apps/sdp-docs/content/docs/wallet-operations/` and `docs/ops/custody-provider-policy.md` when they apply. If the money path changes, add to `docs/decisions/0007-money-admission.md`.
