# Fireblocks quorum QA for a separately authorized policy workspace

**This legacy live test targets production and can transfer real SOL.** For Developer Sandbox, follow [Fireblocks sandbox QA](fireblocks-playwright.md). The sandbox launcher never enables this project.

The initial suite exercises native SOL transfers with a 2-of-3 Fireblocks
transaction approval policy. It submits through SDP's transfer API and observes
the SDP transaction detail page in Playwright. Approver A votes yes, the test
checks that the transfer stays pending without a transaction hash, and a second
request to vote as A leaves the approval count at one. Depending on the fixture,
B approves, B rejects, or the test leaves the second vote outstanding until
Fireblocks times out the transfer. The success case verifies the source,
recipient, amount, and signature on Solana. The rejection and timeout cases
check the provider reason in SDP and the absence of a broadcast signature.

The offline controller tests exercise request signing and binding with an
injected Fireblocks transport. The Developer Sandbox suite separately covers
the Pay form and provider-broadcast Earn calls. Developer Sandbox auto-approval
cannot establish that quorum enforcement works.

## Fireblocks workspace setup

1. Use an isolated workspace with editable policies. The current live spec uses
   a dedicated **Mainnet** workspace and a production SDP project running
   locally, with a small, explicitly chosen amount of SOL. Prefer Fireblocks
   **Testnet** for recurring runs once SDP supports it. Today's SDP sandbox
   selects the separate Developer Sandbox endpoint and `SOL_TEST`, and
   Developer Sandbox policies cannot be edited.
   [Fireblocks workspace comparison](https://developers.fireblocks.com/docs/workspace-environments).
2. Register one **Editor** API user using the SDP-generated CSR, approve it in
   Fireblocks, and connect the QA source vault in SDP. Keep this as the
   integration's initiator. Fund that vault with enough SOL for one chosen
   transfer and the network fee. Use a destination controlled by QA under the
   workspace's destination rules. Keep the numeric Fireblocks vault ID, vault's
   Solana address, and SDP wallet ID on hand.
   [SDP Fireblocks BYOK runbook](../ops/fireblocks-byok.md).
3. Create three separate **Approver** API users in the same workspace. Each
   needs its own Fireblocks API user ID and RSA authentication private key.
   Confirm with Fireblocks that the Approvals REST API is enabled for these
   users and exposes **transaction policy approval requests for SOL TRANSFER**
   in this workspace. Listing the queue alone confirms API access. Use a
   pending QA transaction to verify transaction eligibility and the shape of
   its request payload.
   [Fireblocks Approvals API](https://github.com/fireblocks/ts-sdk/blob/843767151ccd55db537c96398ae6c9286b85e270/docs/apis/ApprovalsApi.md).
4. Generate a separate Ed25519 approval signing key for each Approver. For
   example, run `openssl genpkey -algorithm ED25519 -out approval-a.pem` then
   `openssl pkey -in approval-a.pem -pubout -out approval-a.pub.pem`. As each
   user, register the public PEM with
   `POST /v1/management/api_users/{userId}/approval_keys` using the body fields
   `name` and `approvalApiPublicKey: { algorithm: "EDDSA_ED25519", publicKeyPem }`.
   Record the returned `keyId`. Complete any workspace approval for registration
   and verify that the key is enabled. The preflight compares each configured
   private key's public key with the enabled registration.
   [Approval key model](https://github.com/fireblocks/ts-sdk/blob/843767151ccd55db537c96398ae6c9286b85e270/docs/models/ApprovalApiKey.md).
5. Publish a simple transaction rule that applies specifically to the SDP
   Editor, QA source vault, SOL asset, QA destination, and chosen amounts.
   Require any two of A/B/C, then designate a separate Signer. Keep
   unrelated rules from matching the fixture before this rule. For unattended
   settlement, use a Signer API user paired to a Fireblocks API Co-signer, or
   arrange a human signer for the initial approval run. The REST API casts
   approval votes. The designated signer supplies the transaction signature.
   [Fireblocks Co-signer architecture](https://developers.fireblocks.com/cosigners/overview/cosigner-architecture-overview).
6. Set a supported transaction timeout for the expiry fixture. Allow sufficient
   time for the browser to observe the initial state and for A to approve,
   then leave B and C untouched. Set the test's `terminalTimeoutMs` above the
   provider timeout with room for SDP polling.
   [Fireblocks status reasons](https://developers.fireblocks.com/reference/sub-statuses).

Record the Fireblocks workspace ID from `GET /v1/workspace`. For the request
binding, inspect the `requestPayload` of a pending QA transaction returned by
`GET /v1/approvals` as an eligible voter. Record its exact `requestType` and the
field path from `requestData` to the Fireblocks transaction ID. If the Fireblocks
transaction lookup omits the destination before broadcast, also record the
field path to the destination address from `requestData`. The SDK describes the
envelope and leaves the contents operation-specific. Use fields observed in
your workspace and keep a sanitized example for QA. Contact Fireblocks about
availability if the policy produces no corresponding request or there are no
fields that can safely correlate it. The controller gates votes on that binding.
[Fireblocks approval payload model](https://github.com/fireblocks/ts-sdk/blob/843767151ccd55db537c96398ae6c9286b85e270/docs/models/ApprovalRequestItem.md).

## Run locally

From the repository root, run the credential-free controller checks.

```sh
pnpm --filter sdp-web exec playwright test --config=playwright.fireblocks.config.ts --project=fireblocks-controller
```

For live testing, start the local SDP web server, API and workers with a
persistent database. Use a release channel and organization entitlement that
offer Fireblocks BYOK. Save a browser storage state from an authorized SDP
session for the project. Create a production SDP API key scoped to the test
wallet with wallet/integration reads and transfer read/execute grants. Keep
the storage state, API keys, signing keys and fixture files in a private
directory outside the checkout. Install Playwright Chromium if needed.

Use this fixture shape. All values below are placeholders except for the
loopback origins, amount, and timeout. The request type and paths are
illustrative and must be filled from Fireblocks. The receipt's parent
directory has to exist before the test starts.

```json
{
  "scenario": "approve",
  "allowMainnetTransfer": false,
  "webOrigin": "http://127.0.0.1:3000",
  "apiOrigin": "http://127.0.0.1:8787",
  "storageState": "/private/qa/sdp-session.json",
  "sdpApiKeyFile": "/private/qa/sdp-api-key",
  "receipt": "/private/qa/sol-approve-01.jsonl",
  "projectId": "replace_project_id",
  "walletId": "replace_sdp_wallet_id",
  "source": "REPLACE_WITH_QA_SOURCE_ADDRESS",
  "destination": "REPLACE_WITH_QA_DESTINATION_ADDRESS",
  "amount": "0.001",
  "rpcUrl": "https://REPLACE_WITH_YOUR_MAINNET_RPC",
  "workspaceId": "replace_workspace_id",
  "initiatorId": "replace_sdp_editor_fireblocks_user_id",
  "vaultId": "replace_fireblocks_vault_id",
  "requestBinding": {
    "requestType": "REPLACE_WITH_OBSERVED_VALUE",
    "transactionIdPath": ["replace_transaction_id_field"],
    "destinationPath": ["replace_destination_field"]
  },
  "voters": {
    "A": {
      "userId": "replace_approver_a_id",
      "apiKeyFile": "/private/qa/a-rsa.pem",
      "approvalKeyId": "replace_approval_key_a_id",
      "approvalKeyFile": "/private/qa/a-approval.pem"
    },
    "B": {
      "userId": "replace_approver_b_id",
      "apiKeyFile": "/private/qa/b-rsa.pem",
      "approvalKeyId": "replace_approval_key_b_id",
      "approvalKeyFile": "/private/qa/b-approval.pem"
    },
    "C": {
      "userId": "replace_approver_c_id",
      "apiKeyFile": "/private/qa/c-rsa.pem",
      "approvalKeyId": "replace_approval_key_c_id",
      "approvalKeyFile": "/private/qa/c-approval.pem"
    }
  },
  "terminalTimeoutMs": 180000
}
```

Omit `destinationPath` if the provider exposes the pre-broadcast destination
address directly on the transaction. Keys with IP allowlisting need the local
runner's egress IP in Fireblocks.

Run the read-only check first. It verifies workspace identity, endpoint access,
enabled approval keys, the SDP wallet, and the RPC cluster. The worker uses
the shared production RPC client with only the fixture's `rpcUrl` for this
check and the independent receipt read. The pool verifies mainnet genesis
before reading the vault balance. This adds one balance read to the previous
genesis check on a cold endpoint. Each receipt poll still reads one transaction.
The low balance warning compares the SOL balance with the transfer amount
and excludes network fees.

```sh
FIREBLOCKS_LEGACY_QUORUM=1 FIREBLOCKS_QA_CONFIG=/private/qa/fireblocks.json pnpm --filter sdp-web exec playwright test --config=playwright.fireblocks.config.ts --project=fireblocks-live --grep @preflight
```

For an intentional live transfer, set `allowMainnetTransfer` to true, choose
`approve`, `reject`, or `expire`, and choose an unused receipt path for that
specific operation. Then run:

```sh
FIREBLOCKS_LEGACY_QUORUM=1 FIREBLOCKS_QA_CONFIG=/private/qa/fireblocks.json pnpm --filter sdp-web exec playwright test --config=playwright.fireblocks.config.ts --project=fireblocks-live --grep @transfer
```

The transfer suite persists the intent and its idempotency key before submission.
It appends the SDP transfer ID when SDP returns it. If a case fails or the
outcome is unknown, keep the receipt and reconcile the original in SDP and
Fireblocks before initiating another transfer. The test refuses to reuse a
receipt file and runs with zero retries. Browser traces, screenshots, and video
are disabled in this config. For a controlled rejection or expiry case, keep
all human and automated approvers outside the fixture from voting on the
pending request.
