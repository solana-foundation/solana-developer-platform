import { KeychainCoinbaseAdapter } from "@sdp/custody/providers/coinbase/keychain.adapter";
import { createDfnsApiClient, createIbmHavenApiClient } from "@sdp/custody/providers/dfns/client";
import { KeychainDfnsAdapter } from "@sdp/custody/providers/dfns/keychain.adapter";
import { KeychainIbmHavenAdapter } from "@sdp/custody/providers/ibm-haven/keychain.adapter";
import { localKeyAddress } from "@sdp/custody/providers/local/sender";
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
import { conflict } from "@/lib/errors";
import {
  instrumentVendorPort,
  logVendorCallFailure,
  logVendorCallSuccess,
  type VendorCallContext,
  type VendorCallDetails,
} from "@/runtime/vendor-calls";
import { assertLocalSigningAllowed } from "@/services/adapters/signing";
import { assertCustodyProviderAvailable } from "@/services/provider-availability.service";
import type { Env } from "@/types/env";
import {
  type DefinedCustodyProvider,
  hasCustodyDefinition,
  type WalletSignerFactory,
  walletSignerFactory,
} from "./admitted-signer";
import { keychainSigner } from "./keychain-signer";
import { managedFireblocksCredential, managedLocalCredential } from "./provider-config";

type AdapterFactory = (env: Env) => Promise<SigningPort>;

type SignerFactory = (env: Env) => Promise<WalletSignerFactory>;

const providerAdapterFactories = {
  coinbase_cdp: async (env) => {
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
    });
  },
  para: async (env) => {
    const apiKey = env.PARA_API_KEY;

    if (!apiKey) {
      throw new SigningError("Para configuration is missing API key", "PROVIDER_NOT_CONFIGURED");
    }

    return new KeychainParaAdapter({ apiKey });
  },
  turnkey: async (env) => {
    const apiPublicKey = env.TURNKEY_API_PUBLIC_KEY;
    const apiPrivateKey = env.TURNKEY_API_PRIVATE_KEY;
    const organizationId = env.TURNKEY_ORGANIZATION_ID;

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
    });
  },
  dfns: async (env) => {
    return new KeychainDfnsAdapter({
      client: await createDfnsApiClient(env),
    });
  },
  ibm_haven: async (env) => {
    return new KeychainIbmHavenAdapter({
      client: await createIbmHavenApiClient(env),
    });
  },
  utila: async (env) => {
    return new KeychainUtilaAdapter(buildKeychainUtilaConfig(env));
  },
} satisfies { [K in Exclude<CustodyProvider, DefinedCustodyProvider>]: AdapterFactory };

const walletSignerFactories = {
  fireblocks: async (env) => {
    return walletSignerFactory({
      credential: managedFireblocksCredential(env),
      custodyMode: "managed",
      requestDelayMs: 0,
      // A Managed wallet's proposals are waited on without a record.
      tracking: null,
    });
  },
  local: async (env) => {
    const credential = managedLocalCredential(env);
    const keyAddress = await localKeyAddress(credential.privateKeyBase58);
    const makeSigner = walletSignerFactory({
      credential,
      custodyMode: "managed",
      requestDelayMs: 0,
      tracking: null,
    });
    return async (input) => {
      // A local wallet signs only as the deployment key: a wallet recorded under any other
      // address has no key here.
      if (input.wallet.address !== keyAddress) {
        throw conflict("Custody signer does not match the selected wallet", {
          reason: "runtime_execution_unavailable",
        });
      }
      return makeSigner(input);
    };
  },
  privy: async (env) => {
    const appId = env.PRIVY_APP_ID;
    const appSecret = env.PRIVY_APP_SECRET;
    if (!appId || !appSecret) {
      throw new SigningError(
        "Privy environment variables not configured: PRIVY_APP_ID, PRIVY_APP_SECRET",
        "PROVIDER_NOT_CONFIGURED"
      );
    }
    return walletSignerFactory({
      credential: { provider: "privy", appId, appSecret },
      custodyMode: "managed",
      requestDelayMs: 0,
      tracking: null,
    });
  },
} satisfies { [K in DefinedCustodyProvider]: SignerFactory };

/**
 * Builds what signs for a Managed provider's wallets from the deployment's credentials. The one
 * function every Managed signing path passes through, so it refuses a (provider, managed) pair
 * the release channel leaves out, and `local` outside a self-hosted deployment, before any
 * credential is read.
 *
 * @throws 403 when the pair is outside the release channel.
 */
export async function createManagedSigner(
  env: Env,
  provider: CustodyProvider
): Promise<WalletSignerFactory> {
  assertCustodyProviderAvailable(env, provider, "managed");
  if (provider === "local") {
    assertLocalSigningAllowed(env);
  }
  if (hasCustodyDefinition(provider)) {
    // `return await`, not bare `return`: factories are async and can reject before
    // their first await. Some runtimes report the adopted, briefly handler-less
    // promise as an unhandled rejection.
    return await walletSignerFactories[provider](env);
  }
  const factory: AdapterFactory = providerAdapterFactories[provider];
  return keychainSigner(instrumentCustodyPort(provider, "managed", await factory(env)), provider);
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
