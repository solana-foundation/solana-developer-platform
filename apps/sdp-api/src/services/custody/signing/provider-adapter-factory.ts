import { KeychainCoinbaseAdapter } from "@sdp/custody/providers/coinbase/keychain.adapter";
import { createDfnsApiClient, createIbmHavenApiClient } from "@sdp/custody/providers/dfns/client";
import { KeychainDfnsAdapter } from "@sdp/custody/providers/dfns/keychain.adapter";
import { KeychainIbmHavenAdapter } from "@sdp/custody/providers/ibm-haven/keychain.adapter";
import { KeychainParaAdapter } from "@sdp/custody/providers/para/keychain.adapter";
import { KeychainTurnkeyAdapter } from "@sdp/custody/providers/turnkey/keychain.adapter";
import { buildKeychainUtilaConfig } from "@sdp/custody/providers/utila/config";
import { KeychainUtilaAdapter } from "@sdp/custody/providers/utila/keychain.adapter";
import { SigningError, type SigningPort } from "@sdp/custody/signing";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { CustodyMode, CustodyProvider } from "@sdp/types/custody";
import {
  isMessageModifyingSigner,
  isMessagePartialSigner,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  isTransactionSendingSigner,
  type TransactionSigner,
} from "@solana/kit";
import {
  instrumentVendorPort,
  logVendorCallFailure,
  logVendorCallSuccess,
  type VendorCallContext,
  type VendorCallDetails,
} from "@/runtime/vendor-calls";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import { assertLocalSigningAllowed } from "@/services/adapters/signing";
import { type CustodyCipher, createCustodyCipher } from "@/services/custody-cipher/cipher-router";
import { assertCustodyProviderAvailable } from "@/services/provider-availability.service";
import type { Env } from "@/types/env";
import {
  type CustodyProposals,
  type CustodyTransfers,
  custodyProposals,
  custodyTransfers,
  type DefinedCustodyProvider,
  hasCustodyDefinition,
  type WalletSignerFactory,
  walletSigner,
} from "./admitted-signer";
import { createCustodySender } from "./custody-sender";
import { keychainSigner } from "./keychain-signer";
import { type ProviderConfigRecord, parseConfigRecord } from "./provider-config";
import type { ProposalTracking } from "./sign-with-wallet";

type AdapterFactoryContext<TParsed extends ProviderConfigRecord = ProviderConfigRecord> = {
  env: Env;
  orgId: string;
  parsed: TParsed;
  cipher: CustodyCipher;
};

type AdapterFactory<TParsed extends ProviderConfigRecord = ProviderConfigRecord> = (
  context: AdapterFactoryContext<TParsed>
) => Promise<SigningPort>;

type SignerFactory<TParsed extends ProviderConfigRecord> = (
  context: AdapterFactoryContext<TParsed>
) => Promise<WalletSignerFactory>;

export interface PrivyCredentialAdapterInput {
  appId: string;
  appSecret: string;
  walletId: string;
  requestDelayMs?: number;
}

const providerAdapterFactories = {
  coinbase_cdp: async ({ env, parsed }) => {
    const apiKeyId = env.COINBASE_CDP_API_KEY_ID;
    const apiKeySecret = env.COINBASE_CDP_API_KEY_SECRET;
    const walletSecret = env.COINBASE_CDP_WALLET_SECRET;

    if (!apiKeyId || !apiKeySecret || !walletSecret) {
      throw new SigningError(
        "Coinbase CDP configuration is missing credentials",
        "PROVIDER_NOT_CONFIGURED"
      );
    }

    return new KeychainCoinbaseAdapter({
      apiKeyId,
      apiKeySecret,
      walletSecret,
      requestDelayMs: parsed.requestDelayMs,
    });
  },
  para: async ({ env, parsed }) => {
    const apiKey = env.PARA_API_KEY;
    const requestDelayMs = parsed.requestDelayMs;

    if (!apiKey) {
      throw new SigningError("Para configuration is missing API key", "PROVIDER_NOT_CONFIGURED");
    }

    return new KeychainParaAdapter({
      apiKey,
      requestDelayMs,
    });
  },
  turnkey: async ({ env, parsed }) => {
    const apiPublicKey = env.TURNKEY_API_PUBLIC_KEY;
    const apiPrivateKey = env.TURNKEY_API_PRIVATE_KEY;
    const organizationId = parsed.organizationId ?? env.TURNKEY_ORGANIZATION_ID;
    const requestDelayMs = parsed.requestDelayMs;

    if (!apiPublicKey || !apiPrivateKey || !organizationId) {
      throw new SigningError(
        "Turnkey configuration is missing credentials",
        "PROVIDER_NOT_CONFIGURED"
      );
    }

    return new KeychainTurnkeyAdapter({
      apiPublicKey,
      apiPrivateKey,
      organizationId,
      requestDelayMs,
    });
  },
  dfns: async ({ env }) => {
    return new KeychainDfnsAdapter({
      client: await createDfnsApiClient(env),
    });
  },
  ibm_haven: async ({ env }) => {
    return new KeychainIbmHavenAdapter({
      client: await createIbmHavenApiClient(env),
    });
  },
  utila: async ({ env, parsed }) => {
    return new KeychainUtilaAdapter(
      buildKeychainUtilaConfig(env, {
        vaultId: parsed.vaultId,
      })
    );
  },
} satisfies {
  [K in Exclude<ProviderConfigRecord["provider"], DefinedCustodyProvider>]: AdapterFactory<
    Extract<ProviderConfigRecord, { provider: K }>
  >;
};

const walletSignerFactories = {
  fireblocks: async ({ orgId, parsed, cipher }) => {
    if (!parsed.apiSecretEncrypted) {
      throw new SigningError(
        "Fireblocks config missing encrypted API secret",
        "PROVIDER_NOT_CONFIGURED"
      );
    }
    const apiSecretPem = await cipher.decrypt(orgId, parsed.apiSecretEncrypted);
    // A Managed wallet's proposals are waited on without a record.
    return fireblocksSigner("managed", { apiKey: parsed.apiKey, apiSecretPem }, 0, null);
  },
  local: async ({ orgId, parsed, cipher }) => {
    if (!parsed.encryptedPrivateKey) {
      throw new SigningError(
        "Local custody config missing encrypted private key",
        "PROVIDER_NOT_CONFIGURED"
      );
    }
    const privateKeyBase58 = await cipher.decrypt(orgId, parsed.encryptedPrivateKey);
    const sender = await createCustodySender({ provider: "local", privateKeyBase58 });
    return async (input) =>
      walletSigner({
        provider: "local",
        custodyMode: "managed",
        sender,
        requestDelayMs: 0,
        tracking: null,
        ...input,
      });
  },
  privy: async ({ env, parsed }) => {
    const appId = env.PRIVY_APP_ID ?? parsed.privyAppId;
    const appSecret = env.PRIVY_APP_SECRET;
    if (!appId || !appSecret) {
      throw new SigningError(
        "Privy environment variables not configured: PRIVY_APP_ID, PRIVY_APP_SECRET",
        "PROVIDER_NOT_CONFIGURED"
      );
    }
    return privySigner("managed", { appId, appSecret }, parsed.requestDelayMs ?? 0);
  },
} satisfies {
  [K in DefinedCustodyProvider]: SignerFactory<Extract<ProviderConfigRecord, { provider: K }>>;
};

/**
 * Builds what signs for a stored Managed custody config. The one function every Managed signing
 * path passes through, so it refuses a (provider, managed) pair the release channel leaves out
 * before any decrypt.
 *
 * @param env - Process environment naming the release channel and provider credentials.
 * @param orgId - The organization that owns the config, the decryption context.
 * @param record - The stored custody config row.
 * @param cipher - Decrypts the config's sealed fields.
 * @returns What makes the config's provider's signer for one wallet.
 * @throws 403 when the (provider, managed) pair is outside the release channel.
 */
export async function createSignerFromEncryptedConfig(
  env: Env,
  orgId: string,
  record: SigningConfigRecord,
  cipher: CustodyCipher = createCustodyCipher(env)
): Promise<WalletSignerFactory> {
  assertCustodyProviderAvailable(env, record.provider, "managed");
  // Checked before parsing, which can decrypt: a stored local key must never be
  // loaded in a managed deployment, whatever row exists.
  if (record.provider === "local") {
    assertLocalSigningAllowed(env);
  }
  const parsed = await parseConfigRecord(env, orgId, record, cipher);
  if (hasCustodyDefinition(parsed.provider)) {
    const context = { env, orgId, cipher };
    switch (parsed.provider) {
      case "fireblocks":
        return await walletSignerFactories.fireblocks({ ...context, parsed });
      case "local":
        return await walletSignerFactories.local({ ...context, parsed });
      case "privy":
        return await walletSignerFactories.privy({ ...context, parsed });
      default: {
        const unhandled: never = parsed.provider;
        throw new Error(`Unhandled custody definition: ${String(unhandled)}`);
      }
    }
  }
  const factory = providerAdapterFactories[parsed.provider] as AdapterFactory;
  // `return await`, not bare `return`: factories are async and can reject before
  // their first await. Some runtimes report the adopted, briefly
  // handler-less promise as an unhandled rejection — dropping the await fails
  // shared-module test runs and would log rejection noise in production.
  return keychainSigner(
    instrumentCustodyPort(
      parsed.provider,
      "managed",
      await factory({ env, orgId, parsed, cipher })
    ),
    parsed.provider
  );
}

async function privySigner(
  custodyMode: CustodyMode,
  credential: { appId: string; appSecret: string },
  requestDelayMs: number
): Promise<WalletSignerFactory> {
  const sender = await createCustodySender({ provider: "privy", ...credential });
  return async (input) =>
    walletSigner({
      provider: "privy",
      custodyMode,
      sender,
      requestDelayMs,
      tracking: null,
      ...input,
    });
}

async function fireblocksSigner(
  custodyMode: CustodyMode,
  credential: { apiKey: string; apiSecretPem: string },
  requestDelayMs: number,
  tracking: ProposalTracking | null
): Promise<WalletSignerFactory> {
  const sender = await createCustodySender({ provider: "fireblocks", ...credential });
  return async (input) =>
    walletSigner({
      provider: "fireblocks",
      custodyMode,
      sender,
      requestDelayMs,
      tracking,
      ...input,
    });
}

// Adapters cache one signer per wallet and kit rejects two signer objects for
// one address, so each signer keeps exactly one instrumented twin.
const instrumentedSigners = new WeakMap<TransactionSigner, TransactionSigner>();

function instrumentCustodyPort(
  provider: CustodyProvider,
  custodyMode: CustodyMode,
  port: SigningPort
): SigningPort {
  const context: VendorCallContext = {
    cluster: currentClusterScope().cluster,
    custody_mode: custodyMode,
  };
  const instrumented = instrumentVendorPort(provider, port, undefined, context);
  const getTransactionSigner: SigningPort["getTransactionSigner"] = async (...args) =>
    instrumentSigner(provider, context, await instrumented.getTransactionSigner(...args));
  const withSigners: SigningPort = Object.create(instrumented);
  Object.defineProperty(withSigners, "getTransactionSigner", { value: getTransactionSigner });
  return withSigners;
}

// Inherits from the signer instead of copying or proxying it: signers may be
// frozen kit objects or class instances with private fields.
function instrumentSigner(
  provider: CustodyProvider,
  context: VendorCallContext,
  signer: TransactionSigner
): TransactionSigner {
  const existing = instrumentedSigners.get(signer);
  if (existing) {
    return existing;
  }
  const details: VendorCallDetails = { boundary: "adapter_operation", ...context };
  const instrumented: TransactionSigner = Object.create(signer);
  if (isTransactionPartialSigner(signer)) {
    defineTimedCall(
      instrumented,
      provider,
      "signTransactions",
      details,
      signer.signTransactions.bind(signer)
    );
  }
  if (isTransactionModifyingSigner(signer)) {
    defineTimedCall(
      instrumented,
      provider,
      "modifyAndSignTransactions",
      details,
      signer.modifyAndSignTransactions.bind(signer)
    );
  }
  if (isTransactionSendingSigner(signer)) {
    defineTimedCall(
      instrumented,
      provider,
      "signAndSendTransactions",
      details,
      signer.signAndSendTransactions.bind(signer)
    );
  }
  if (isMessagePartialSigner(signer)) {
    defineTimedCall(
      instrumented,
      provider,
      "signMessages",
      details,
      signer.signMessages.bind(signer)
    );
  }
  if (isMessageModifyingSigner(signer)) {
    defineTimedCall(
      instrumented,
      provider,
      "modifyAndSignMessages",
      details,
      signer.modifyAndSignMessages.bind(signer)
    );
  }
  instrumentedSigners.set(signer, instrumented);
  return instrumented;
}

function defineTimedCall<TArgs extends unknown[], TResult>(
  target: TransactionSigner,
  provider: CustodyProvider,
  operation: string,
  details: VendorCallDetails,
  call: (...args: TArgs) => Promise<TResult>
): void {
  const timed = async (...args: TArgs): Promise<TResult> => {
    const startedAt = Date.now();
    try {
      const result = await call(...args);
      logVendorCallSuccess(provider, operation, startedAt, details);
      return result;
    } catch (error) {
      logVendorCallFailure(provider, operation, error, startedAt, details);
      throw error;
    }
  };
  Object.defineProperty(target, operation, { value: timed });
}

/**
 * Builds what signs for a BYOK Privy Connection's stored credential. The one function every BYOK
 * Privy signing path passes through, so it refuses the (privy, byok) pair when the release
 * channel leaves it out, before reading the input.
 *
 * @param env - Process environment naming the release channel.
 * @param input - The connection's decrypted Privy credential and request delay.
 * @returns What makes the Connection's signer for one wallet.
 * @throws 403 when the (privy, byok) pair is outside the release channel.
 */
export async function createPrivySignerFromCredential(
  env: Env,
  input: PrivyCredentialAdapterInput
): Promise<WalletSignerFactory> {
  assertCustodyProviderAvailable(env, "privy", "byok");
  if (!input.appId || !input.appSecret || !input.walletId) {
    throw new SigningError("Privy credential or wallet is unavailable", "PROVIDER_NOT_CONFIGURED");
  }
  return privySigner(
    "byok",
    { appId: input.appId, appSecret: input.appSecret },
    input.requestDelayMs ?? 0
  );
}

/**
 * Builds what signs, inside a request, for a BYOK Fireblocks Connection's stored credential. It
 * refuses the (fireblocks, byok) pair when the release channel leaves it out, before reading the
 * input.
 */
export async function createFireblocksSignerFromCredential(
  env: Env,
  input: {
    apiKey: string;
    apiSecretPem: string;
    walletId: string;
    requestDelayMs?: number;
    tracking: ProposalTracking;
  }
): Promise<WalletSignerFactory> {
  assertCustodyProviderAvailable(env, "fireblocks", "byok");
  if (!input.apiKey || !input.apiSecretPem || !input.walletId) {
    throw new SigningError(
      "Fireblocks credential or wallet is unavailable",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  return fireblocksSigner(
    "byok",
    { apiKey: input.apiKey, apiSecretPem: input.apiSecretPem },
    input.requestDelayMs ?? 0,
    input.tracking
  );
}

/**
 * The Custody Proposal handlers of a BYOK Fireblocks Connection's credential, for the admitted
 * proposer that keeps a proposal across requests. `admit` runs before every create.
 */
export async function createFireblocksProposalsFromCredential(
  credential: { apiKey: string; apiSecretPem: string },
  admit: () => Promise<void>
): Promise<CustodyProposals> {
  return custodyProposals({
    provider: "fireblocks",
    custodyMode: "byok",
    sender: await createCustodySender({ provider: "fireblocks", ...credential }),
    admit,
  });
}

/**
 * The transfer handlers of a BYOK Fireblocks Connection's credential, for the admitted proposer
 * and its recovery. `admit` runs before every create.
 */
export async function createFireblocksTransfersFromCredential(
  credential: { apiKey: string; apiSecretPem: string },
  admit: () => Promise<void>
): Promise<CustodyTransfers> {
  return custodyTransfers({
    provider: "fireblocks",
    custodyMode: "byok",
    sender: await createCustodySender({ provider: "fireblocks", ...credential }),
    admit,
  });
}
