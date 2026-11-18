import { useEffect, useState } from "react";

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
import { useBunker, useBunkerMode, useConnectedWallet } from "@/queries";
import { fundOnSurfnet, useFunded } from "@/surfnet-funding";
import { createTestWallet, isTestWallet } from "@/test-wallet";

type Derivation =
  | { state: "idle" | "signing" }
  | { state: "done"; valid: boolean }
  | { state: "failed"; message: string };

/// A browser wallet such as Solflare, through the Wallet Standard. In bunker mode the wallet signs
/// the text of each intent, and its bunker's vault holds the funds. Otherwise it signs transactions
/// from its own account. The surfnet funds the account that spends with cheatcodes, so the wallet
/// signs with a key that holds nothing on mainnet.
export function BrowserWallet() {
  const [wallets, setWallets] = useState<StandardWallet[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [derivation, setDerivation] = useState<Derivation>({ state: "idle" });
  const connected = useConnectedWallet();
  const mode = useBunkerMode();
  const bunker = useBunker().data ?? null;
  const spender = mode ? (bunker?.vault ?? null) : (connected?.account.address ?? null);
  const funded = useFunded(spender);

  useEffect(() => watchWallets(setWallets), []);

  const run = (action: () => Promise<void>) =>
    action().catch((error: unknown) =>
      setFailure(error instanceof Error ? error.message : String(error))
    );

  return (
    <div className="card f-section" id="browser-wallet">
      <div>
        <div className="section-title">Browser wallet</div>
        <div className="section-sub">
          {mode
            ? "The wallet signs the text that it shows. The bunker runs only that text, and a local wallet pays the fees."
            : "The wallet signs the transaction. The page shows the message, and the chain checks it."}
        </div>
      </div>

      <label className="switch-row">
        <span>
          <span className="switch-label">Bunker mode</span>
          <span className="section-sub">
            The funds sit in a vault that only the wallet's signed text moves.
          </span>
        </span>
        <span className="toggle">
          <input
            type="checkbox"
            checked={mode}
            onChange={(event) => {
              bunkerMode.set(event.target.checked);
            }}
          />
          <span className="toggle-track" />
          <span className="toggle-thumb" />
        </span>
      </label>

      {failure !== null && <div className="callout callout-red error-text">{failure}</div>}

      {connected === null ? (
        <WalletPicker
          wallets={wallets}
          onConnect={(load) => run(async () => connectedWallet.set(await connect(await load())))}
        />
      ) : (
        <>
          {isTestWallet(connected.wallet) && (
            <div className="callout callout-amber">
              Test key: the page holds this key and signs with no prompt. Install Phantom or
              Solflare and reload to see the text in a real wallet.
            </div>
          )}
          <div className="data-rows">
            <div className="data-row">
              <span className="dr-label">{connected.wallet.name}</span>
              <span className="dr-value long-value">
                <code>{connected.account.address}</code>
              </span>
            </div>
            {mode && bunker !== null && (
              <div className="data-row">
                <span className="dr-label">Bunker vault</span>
                <span className="dr-value long-value">
                  <code>{bunker.vault}</code>
                </span>
              </div>
            )}
          </div>
          <div className="wallet-actions">
            <button
              type="button"
              className="btn btn-sec-sm"
              onClick={() => {
                connectedWallet.set(null);
                setDerivation({ state: "idle" });
              }}
            >
              Disconnect
            </button>
            <button
              type="button"
              className="btn btn-sec-sm"
              disabled={funded || spender === null}
              onClick={() => run(() => fundOnSurfnet(spender ?? ""))}
            >
              {funded ? "Funded" : "Fund on the surfnet"}
            </button>
            <button
              type="button"
              className="btn btn-sec-sm"
              disabled={derivation.state === "signing"}
              onClick={() => run(() => derive(connected, setDerivation))}
            >
              Derive private keys
            </button>
          </div>
          <DerivationResult derivation={derivation} />
        </>
      )}
    </div>
  );
}

/// Each registered extension, or the test key when no extension registers.
function WalletPicker(props: {
  wallets: StandardWallet[];
  onConnect: (load: () => Promise<StandardWallet>) => void;
}) {
  if (props.wallets.length === 0) {
    return (
      <div className="callout callout-gray">
        <div>
          No wallet extension registered. Phantom or Solflare shows the text of each intent as it
          signs. Without one, a test key in the page signs with no prompt.
        </div>
        <button
          type="button"
          className="btn btn-sec-sm"
          onClick={() => props.onConnect(createTestWallet)}
        >
          Use a test key
        </button>
      </div>
    );
  }

  return (
    <div className="data-rows">
      {props.wallets.map((wallet) => (
        <button
          type="button"
          key={wallet.name}
          className="btn btn-sec-sm"
          onClick={() => props.onConnect(async () => wallet)}
        >
          Connect {wallet.name}
        </button>
      ))}
    </div>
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
    update({ state: "failed", message: error instanceof Error ? error.message : String(error) });
  }
}

/// The header's wallet control: a connect button for each extension, or the connected account. The
/// surfnet funds the account that spends as soon as it is known. The Browser wallet card holds bunker
/// mode, funding, and disconnect.
export function WalletButton() {
  const [wallets, setWallets] = useState<StandardWallet[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const connected = useConnectedWallet();
  const mode = useBunkerMode();
  const bunker = useBunker().data ?? null;
  const spender = mode ? (bunker?.vault ?? null) : (connected?.account.address ?? null);
  const funded = useFunded(spender);

  useEffect(() => watchWallets(setWallets), []);
  useEffect(() => {
    if (spender !== null && !funded) {
      fundOnSurfnet(spender).catch((error: unknown) => setFailure(String(error)));
    }
  }, [spender, funded]);

  const connectWith = (load: () => Promise<StandardWallet>) =>
    load()
      .then(connect)
      .then(connectedWallet.set)
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : String(error))
      );

  if (connected === null) {
    const choices =
      wallets.length === 0
        ? [{ label: "Use a test key", load: createTestWallet }]
        : wallets.map((wallet) => ({ label: `Connect ${wallet.name}`, load: async () => wallet }));

    return (
      <div className="wallet-button">
        {choices.map((choice) => (
          <button
            type="button"
            key={choice.label}
            className="btn btn-pri"
            onClick={() => connectWith(choice.load)}
          >
            {choice.label}
          </button>
        ))}
        {failure !== null && <span className="error-text">{failure}</span>}
      </div>
    );
  }

  return (
    <a
      className="wallet-button wallet-chip"
      href="#browser-wallet"
      title={`${connected.wallet.name}${mode ? " bunker" : ""}, ${funded ? "funded" : "funding"} on the surfnet`}
    >
      <strong>me</strong>
      <code>{spender === null ? "…" : `${spender.slice(0, 4)}…${spender.slice(-4)}`}</code>
      {mode && <span className="badge badge-gray">bunker</span>}
    </a>
  );
}
