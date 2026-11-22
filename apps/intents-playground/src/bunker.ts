// Bunker mode: the browser wallet signs the text of each intent, never a transaction. The funds sit
// in the bunker's vault, a PDA. A local wallet or Kora pays the network fees. The request
// names the vault as its wallet. The service resolves the signing authority from chain state.

import { api, type Bunker } from "@/api";
import { type Connected, signMessageChecked } from "@/browser-wallet";
import { base58 } from "@/encoding";
import { createStore } from "@/store";
import { bunkerAddresses } from "@/verifier";

const BUNKER_MODE_KEY = "intents-playground.bunkerMode";

/// Whether the browser wallet acts through its bunker. The browser keeps it across reloads, and it
/// starts off where the browser keeps nothing.
export const bunkerMode = createStore(readBunkerMode());

bunkerMode.subscribe(() => {
  try {
    localStorage.setItem(BUNKER_MODE_KEY, String(bunkerMode.get()));
  } catch {
    // The browser blocks storage, so the mode lasts until the page reloads.
  }
});

function readBunkerMode(): boolean {
  try {
    return localStorage.getItem(BUNKER_MODE_KEY) === "true";
  } catch {
    return false;
  }
}

/// Whether `request` spends from the vault: a bunker's vault is no key, so only the bunker can sign
/// for it.
export function spendsFrom(request: object, vault: string): boolean {
  return JSON.stringify(request).includes(`"${vault}"`);
}

/// The wallet signs the text as it is, and the page checks the signature before it continues,
/// because a wallet that signs other bytes would only fail onchain. The signature is base58.
export async function signText(connected: Connected, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const signature = await signMessageChecked(
    connected,
    bytes,
    "the text, so the page does not send it"
  );

  return base58(signature);
}

/// The owner's bunker, with the addresses that the page derives itself. The service's answer must
/// name the same ones, so a service cannot have the page label another address as the owner's.
export async function bunkerOf(owner: string): Promise<Bunker> {
  const [served, derived] = await Promise.all([api.bunker(owner), bunkerAddresses(owner)]);

  if (served.bunker !== derived.bunker || served.vault !== derived.vault) {
    throw new Error("The service names another bunker than the owner's key derives.");
  }

  if (!served.walletRegistered) {
    const wallets = served.relay ? [] : await api.wallets();
    const payer = served.relay ? null : wallets.find((wallet) => wallet.name === "alice")?.address;
    if (payer === undefined) throw new Error("No fee payer is available for wallet setup.");

    const created = await api.createBunkerWallet(owner, payer);
    if (created.wallet.address !== derived.vault) {
      throw new Error("The wallet setup names another vault.");
    }

    if (created.transaction !== null) {
      await api.send(created.transaction, []);
      await waitForRegistration(owner);
    }

    return { ...served, walletRegistered: true, bunker: derived.bunker, vault: derived.vault };
  }

  return { ...served, bunker: derived.bunker, vault: derived.vault };
}

async function waitForRegistration(owner: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await api.bunker(owner)).walletRegistered) return;

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("The wallet registration has not appeared yet.");
}

export async function saveBunkerPolicy(
  connected: Connected,
  bunker: Bunker,
  seconds: number
): Promise<void> {
  const wallets = bunker.relay ? [] : await api.wallets();
  const payer = bunker.relay ? null : wallets.find((wallet) => wallet.name === "alice")?.address;
  if (payer === undefined) throw new Error("No fee payer is available.");

  const prepared = await api.prepareWalletSettings(bunker.vault, seconds, payer);
  const authorization = prepared.authorization;
  const utc = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
  const expected =
    `set maximum message lifetime to ${seconds} seconds for bunker vault ${bunker.vault}` +
    ` || bunker settings on mainnet | nonce ${authorization.nonce}` +
    ` | valid from ${utc(authorization.issuedAt)} | expires ${utc(authorization.expiresAt)}`;
  if (
    authorization.maxMessageAgeSeconds !== seconds ||
    prepared.text !== expected ||
    authorization.expiresAt <= authorization.issuedAt ||
    authorization.expiresAt - authorization.issuedAt > bunker.maxMessageAgeSeconds
  ) {
    throw new Error("The service returned another settings authorization.");
  }

  const signature = await signText(connected, expected);
  const completed = await api.submitWalletSettings(bunker.vault, authorization, signature);
  if (completed.transaction !== null) await api.send(completed.transaction, []);
}
