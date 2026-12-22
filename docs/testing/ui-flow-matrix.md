# UI flow matrix

Maps every dashboard section to the Playwright spec that exercises its
critical flows. `GAP` means the section is only touched by the read-only page
sweep (`gcp-read-only-z-pages.e2e.spec.ts`), which verifies the page renders
but not that its flows work.

`scripts/check-ui-flow-coverage.mjs` runs in CI and fails when a dashboard
section is missing from this table, when a row references a spec file that no
longer exists, or when a row names a section that was removed. Adding a new
dashboard section therefore requires adding a row here — either with its spec
or with an explicit `GAP`.

| Section        | Critical flows                               | Spec                                                                                               |
| -------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| account        | profile, security, and preferences           | GAP                                                                                                |
| activity       | search, filter and open the ledger           | payments-command-center.e2e.spec.ts                                                                |
| allowlist      | manage the address allowlist                 | GAP                                                                                                |
| feedback       | send feedback to the SDP team                | GAP                                                                                                |
| api-keys       | create, reveal, and revoke API keys          | api-keys.e2e.spec.ts                                                                               |
| integrations   | connect and manage integrations              | GAP                                                                                                |
| issuance       | issue a token end to end                     | issuance.e2e.spec.ts                                                                               |
| markets        | market listings and detail                   | GAP                                                                                                |
| payments       | transfer, recurring payments, command center | payments-transfer.e2e.spec.ts, payments-recurring.e2e.spec.ts, payments-command-center.e2e.spec.ts |
| settings       | workspace settings, members and roles        | GAP                                                                                                |
| tokens         | token management                             | GAP                                                                                                |
| wallets        | create and manage wallets                    | wallets.e2e.spec.ts                                                                                |
| [...unmatched] | a missing page keeps the Project's shell     | project-url-scope.e2e.spec.ts                                                                      |

Dedicated specs also cover sign-in and sign-up (`auth-entry.e2e.spec.ts`) and theming (`theme.e2e.spec.ts`).
