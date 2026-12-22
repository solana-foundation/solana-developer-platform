// Public mainnet RPC fixtures captured for PR #3124; no keys or credentials.
export const WISDOMTREE_CREDENTIAL_FIXTURE = {
  // biome-ignore lint/security/noSecrets: a public on-chain mint address
  mintAddress: "H5Px1r2SWaWpCcPxFm4vGyAs2YYmQ6gyBQhG3brkLrp5",
  mintDataBase64:
    // biome-ignore lint/security/noSecrets: a public on-chain mint account snapshot
    "AQAAAMcQJk8nYXbSyDvD/+QSLdEpim0v8a/Th5Rr7GfExabLbwkAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAARIAQAAPuJ2FTwKjm2ceUyKz9jasrbpf1dVq06bCcHiC7tAl/e7bQxUSc2cNGYc/VRYWeU/NQyHCypwilSISuUugo0lWCQAAAAwAIAAPuJ2FTwKjm2ceUyKz9jasrbpf1dVq06bCcHiC7tAl/RMAyAAPuJ2FTwKjm2ceUyKz9jasrbpf1dVq06bCcHiC7tAl/e7bQxUSc2cNGYc/VRYWeU/NQyHCypwilSISuUugo0lWFgAAAFdpc2RvbVRyZWUgS1lDIFRva2VuIDEFAAAAV0tZQzFdAAAAaHR0cHM6Ly9nYXRld2F5LnBpbmF0YS5jbG91ZC9pcGZzL2JhZmtyZWlnMmJvY2NiM2Rya3cyemplMjZjb3FkY3FiY201YzJzcnM3MnE0endobmZ2NGtsbDJ0NmFlAAAAAA==",
  mintObservedSlot: 479299844,
  // biome-ignore lint/security/noSecrets: a public on-chain token account address
  holderAddress: "16NZGMGVAHGdhPch5JAXg7xsZVaLgLsoREhLfk4T7md",
  // biome-ignore lint/security/noSecrets: a public on-chain owner address
  holderOwner: "gvMXwkSQxPvydMkaz4WkXGD7FfzYZ2RQe6ogS8z8thS",
  holderDataBase64:
    "7ttDFRJzZw0Zhz9VFhZ5T81DIcLKnCKVIhK5S6CjSVYKOfqpJ+svAF+rtOHYRhT0Ao1JkcEqZg1Ie3qcWwBwHQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgcAAAANAAAA",
  // The fund hook's ExtraAccountMetaList: the accounts every WTGXX transfer must carry.
  hookAccountListBase64:
    // biome-ignore lint/security/noSecrets: a public on-chain account snapshot
    "aSVlxUv7ZhqzAAAABQAAAAEBEWNvbXBsaWFuY2VfY29uZmlnAwEAAAAAAAAAAAAAAAAAAIyXJY9OJInxuz0QKRSODYMLWhOZ2v8QhASOe9jb6fhZAAAABt324e51j94YQl285GzN2rYa/E2DuQ0n/r35KNihi/wAAIYEACAgAwcEBSggAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAhgQCICADBwQFKCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
  hookAccountListObservedSlot: 484366073,
} as const;
