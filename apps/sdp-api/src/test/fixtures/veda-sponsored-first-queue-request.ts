import type { EarnVaultQueuedWithdrawalRequestPlan } from "@sdp/earn/types";

/**
 * The sponsored first request the Veda client builds for the recorded devnet
 * Test Vault. `packages/sdp-veda/src/sdk-rpc-budget.test.ts` pins this exact
 * plan by digest, and `vault-queued-withdraw.packet-size.test.ts` checks that
 * this copy still matches it. The sponsor funds the holder's withdraw state
 * and both the destination and queue token accounts.
 */
export const VEDA_SPONSORED_FIRST_QUEUE_REQUEST: EarnVaultQueuedWithdrawalRequestPlan = {
  cluster: "devnet",
  instructions: [
    {
      programAddress: "11111111111111111111111111111111",
      accounts: [
        {
          address: "8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q",
          role: 3,
        },
        {
          address: "FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy",
          role: 1,
        },
      ],
      data: "AgAAAMBiHgAAAAAA",
    },
    {
      programAddress: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      accounts: [
        {
          address: "8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q",
          role: 3,
        },
        {
          address: "BnS5tW63qUR2uNzNSztBijwYKKiH49Ap2S8VmTcHUduz",
          role: 1,
        },
        {
          address: "FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy",
          role: 0,
        },
        {
          address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
          role: 0,
        },
        {
          address: "11111111111111111111111111111111",
          role: 0,
        },
        {
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          role: 0,
        },
      ],
      data: "AQ==",
    },
    {
      programAddress: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      accounts: [
        {
          address: "8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q",
          role: 3,
        },
        {
          address: "68aMB8WtqGrDjuDSrqxFPMfsVUSQbvf4Dwe9PQG9fQ7B",
          role: 1,
        },
        {
          address: "8QVcaE2Uk981p9r6VUzViXmEpkFJopsjmgtCENVkDmUM",
          role: 0,
        },
        {
          address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
          role: 0,
        },
        {
          address: "11111111111111111111111111111111",
          role: 0,
        },
        {
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          role: 0,
        },
      ],
      data: "AQ==",
    },
    {
      programAddress: "fh8uapqMe4GWhep9rt9qZ56Pxi9SYszkuDKXckYMQTT",
      accounts: [
        {
          address: "FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy",
          role: 3,
        },
        {
          address: "9FxKFPfYigegcqPzaUJTCFHWGEVaF1weZrgn7bXoZ4PN",
          role: 1,
        },
        {
          address: "11111111111111111111111111111111",
          role: 0,
        },
      ],
      data: "aZo36Jx/pOs=",
    },
    {
      programAddress: "fh8uapqMe4GWhep9rt9qZ56Pxi9SYszkuDKXckYMQTT",
      accounts: [
        {
          address: "FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy",
          role: 3,
        },
        {
          address: "7XbSKzG8Kf1qsprNV1XE9YHNNpSV7jZBWLx1n4B6tSDf",
          role: 0,
        },
        {
          address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
          role: 0,
        },
        {
          address: "FJ7Wonf13SNc5jiVWbBB1Crgfd4GGx7Ak7J9NL2fsksP",
          role: 0,
        },
        {
          address: "9FxKFPfYigegcqPzaUJTCFHWGEVaF1weZrgn7bXoZ4PN",
          role: 1,
        },
        {
          address: "EYWsvqtwRSaH5C5HjNHBxC4KxmUtYmspS35PcxcvSNn3",
          role: 1,
        },
        {
          address: "8QVcaE2Uk981p9r6VUzViXmEpkFJopsjmgtCENVkDmUM",
          role: 0,
        },
        {
          address: "CdV7pjj6WANsdasKsBvdKAn7qJL7cQ2Q3CJMBEe13WAV",
          role: 0,
        },
        {
          address: "GLVe7ESJ12zKv1RSSSWqzg4QhCiP8aXr4Dh6j2yPkwxm",
          role: 1,
        },
        {
          address: "CoaoRNSGrezz2KYEUGLxcRPHhAkY7ra9CT9EHLCDPaBz",
          role: 1,
        },
        {
          address: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
          role: 0,
        },
        {
          address: "11111111111111111111111111111111",
          role: 0,
        },
        {
          address: "ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J",
          role: 0,
        },
        {
          address: "3wbKP5UGLT7gAZBAsLjvPC1NbfnWKtT3Dq7cniMWkzfU",
          role: 1,
        },
        {
          address: "5EvvuQymABMMxxSbEimEKcBsqcZ9rGXjCdfXGbre2xQk",
          role: 0,
        },
        {
          address: "7wrwtBbfta8Sf95VqeVTii2dp6mBttdhRf1xY1ba1Ady",
          role: 0,
        },
        {
          address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
          role: 0,
        },
        {
          address: "BmTjMtZGcvx5XB7LwRaGq3x9hdHG1SziYikjP9BAgoE2",
          role: 0,
        },
        {
          address: "5FenToYPfPJ9xdkJJXaFdp1jGp8P27p48rmUoR8AMGAJ",
          role: 0,
        },
        {
          address: "J8PyJijc6W6rF94SgbSUd7yn5oM8oHx2BwwhMXu9SLAb",
          role: 0,
        },
        {
          address: "ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J",
          role: 0,
        },
        {
          address: "EuNr2hKomAGZUwADhBy7y2eD5AFjXWqnCoqp3hKsqQEc",
          role: 0,
        },
        {
          address: "6sQ6LuYjnBbBoZp3atdEXnava3u2DVRxxQfhajsxeEG",
          role: 0,
        },
      ],
      data: "iV+7YPqKH7YAAAAAAAAAAAEAAAAAAAAAAAA8AAAA",
    },
  ],
  lookupTables: [],
  assetIdentity: {
    depositTokenMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    shareMint: "CdV7pjj6WANsdasKsBvdKAn7qJL7cQ2Q3CJMBEe13WAV",
  },
  accepted: { shares: "0.000001" },
  requestAddress: "EYWsvqtwRSaH5C5HjNHBxC4KxmUtYmspS35PcxcvSNn3",
  expectedRequest: {
    assetMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    shares: "0.000001",
    assets: "0.000001",
    discountBps: 0,
    maturityTimestamp: "1793045348",
    deadlineTimestamp: "1793045408",
  },
};
