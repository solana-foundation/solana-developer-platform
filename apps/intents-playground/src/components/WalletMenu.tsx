import { useEffect, useRef, useState } from "react";
import {
  type Connected,
  connect,
  connectedWallet,
  derivationMessage,
  type StandardWallet,
  signMessage,
  verifySignature,
  watchWallets,
} from "@/browser-wallet";
import { bunkerMode } from "@/bunker";
import { BunkerSettings } from "@/components/BunkerSettings";
import { Switch } from "@/components/Switch";
import { errorMessage } from "@/errors";
import { shortAddress } from "@/known";
import { useBunker, useBunkerMode, useConnectedWallet } from "@/queries";
import { fundWallet, useFunded } from "@/surfnet-funding";
import { createTestWallet, isTestWallet } from "@/test-wallet";

type Derivation =
  | { state: "idle" | "signing" }
  | { state: "done"; valid: boolean }
  | { state: "failed"; message: string };

/// The header's wallet menu: each wallet that registers through the Wallet Standard, a test key, and
/// bunker mode. In bunker mode the wallet signs the text of each intent, and its bunker's vault holds
/// the funds. Otherwise it signs transactions from its own account. The surfnet funds both with
/// cheatcodes as soon as the wallet connects, so the wallet signs with a key that holds nothing on
/// mainnet.
export function WalletMenu() {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const connected = useConnectedWallet();
  const mode = useBunkerMode();
  const bunker = useBunker().data ?? null;
  const spender = mode ? (bunker?.vault ?? null) : (connected?.account.address ?? null);
  const funded = useFunded(spender);

  const owner = connected?.account.address ?? null;

  useEffect(() => {
    if (owner !== null) fundWallet(owner).catch((error: unknown) => setFailure(String(error)));
  }, [owner]);

  useEffect(() => {
    if (!open) return;

    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };

    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const connectWith = (load: () => Promise<StandardWallet>) => {
    setFailure(null);
    load()
      .then(connect)
      .then(connectedWallet.set)
      .catch((error: unknown) => setFailure(errorMessage(error)));
  };

  return (
    <div className="wallet-menu" ref={menu}>
      <button
        type="button"
        className={connected === null ? "btn btn-pri" : "wallet-chip"}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={
          connected === null
            ? undefined
            : `${connected.wallet.name}${mode ? " bunker" : ""}, ${funded ? "funded" : "funding"} on the surfnet`
        }
      >
        {connected === null ? (
          "Connect wallet"
        ) : (
          <>
            <strong>me</strong>
            <code>{spender === null ? "…" : shortAddress(spender)}</code>
          </>
        )}
        {mode && <span className="badge badge-gray">bunker</span>}
        <span className="wallet-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <div className="wallet-dropdown">
          {connected === null ? (
            <WalletChoices onConnect={connectWith} />
          ) : (
            <ConnectedWallet connected={connected} vault={mode ? (bunker?.vault ?? null) : null} />
          )}
          {failure !== null && <div className="callout callout-red error-text">{failure}</div>}
          <Switch
            label="Bunker mode"
            sub={
              mode
                ? bunker?.relay
                  ? "The wallet signs the intent and its relay fee. Local Kora signs and sends automatically."
                  : "The wallet signs the text that it shows. The bunker's vault spends, and a local wallet pays."
                : "The wallet signs the transaction. The page shows the message, and the chain checks it."
            }
            checked={mode}
            onChange={bunkerMode.set}
          />
          {mode && connected !== null && bunker !== null && (
            <BunkerSettings key={bunker.vault} connected={connected} bunker={bunker} />
          )}
        </div>
      )}
    </div>
  );
}

/// Each wallet that registers, then the test key, which the page holds itself.
function WalletChoices(props: { onConnect: (load: () => Promise<StandardWallet>) => void }) {
  const [wallets, setWallets] = useState<StandardWallet[]>([]);

  useEffect(() => watchWallets(setWallets), []);

  return (
    <div className="wallet-choices">
      {wallets.map((wallet) => (
        <button
          type="button"
          key={wallet.name}
          className="wallet-choice"
          onClick={() => props.onConnect(async () => wallet)}
        >
          <img src={wallet.icon} alt="" width={24} height={24} />
          {wallet.name}
        </button>
      ))}
      {wallets.length === 0 && (
        <div className="section-sub">
          No wallet extension registered. Phantom or Solflare shows the text of each intent as it
          signs.
        </div>
      )}
      <button
        type="button"
        className="wallet-choice"
        onClick={() => props.onConnect(createTestWallet)}
      >
        <span className="wallet-choice-icon" aria-hidden="true">
          ⚿
        </span>
        Test key
      </button>
    </div>
  );
}

function ConnectedWallet({ connected, vault }: { connected: Connected; vault: string | null }) {
  const [derivation, setDerivation] = useState<Derivation>({ state: "idle" });

  return (
    <>
      {isTestWallet(connected.wallet) && (
        <div className="callout callout-amber">
          Test key: the page holds this key and signs with no prompt. Install Phantom or Solflare
          and reload to see the text in a real wallet.
        </div>
      )}
      <div className="data-rows">
        <div className="data-row">
          <span className="dr-label">{connected.wallet.name}</span>
          <span className="dr-value long-value">
            <code>{connected.account.address}</code>
          </span>
        </div>
        {vault !== null && (
          <div className="data-row">
            <span className="dr-label">Bunker vault</span>
            <span className="dr-value long-value">
              <code>{vault}</code>
            </span>
          </div>
        )}
      </div>
      <div className="wallet-actions">
        <button type="button" className="btn btn-sec-sm" onClick={() => connectedWallet.set(null)}>
          Disconnect
        </button>
        <button
          type="button"
          className="btn btn-sec-sm"
          disabled={derivation.state === "signing"}
          onClick={() => derive(connected, setDerivation)}
        >
          Derive private keys
        </button>
      </div>
      <DerivationResult derivation={derivation} />
    </>
  );
}

function DerivationResult({ derivation }: { derivation: Derivation }) {
  switch (derivation.state) {
    case "idle":
      return null;
    case "signing":
      return <div className="section-sub">Waiting for the wallet to sign…</div>;
    case "done":
      return derivation.valid ? (
        <div className="callout">
          The wallet signed the exact derivation bytes. Its private keys derive from them.
        </div>
      ) : (
        <div className="callout callout-red">
          The wallet signed other bytes, so no key derives from it.
        </div>
      );
    case "failed":
      return <div className="callout callout-red error-text">{derivation.message}</div>;
  }
}

async function derive(connected: Connected, update: (derivation: Derivation) => void) {
  update({ state: "signing" });

  try {
    const message = derivationMessage(connected.account.publicKey);
    const signature = await signMessage(connected, message);

    update({
      state: "done",
      valid: await verifySignature(connected.account.publicKey, message, signature),
    });
  } catch (error) {
    update({ state: "failed", message: errorMessage(error) });
  }
}
