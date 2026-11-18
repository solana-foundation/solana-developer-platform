import type { ListedImplementation, ListedInterface, Recipe, Registry, Wallet } from "@/api";
import { recipeOf } from "@/api";
import { spendsFrom } from "@/bunker";
import { BunkerConsole } from "@/components/BunkerConsole";
import { Code, hexDump } from "@/components/Code";
import { Console } from "@/components/Console";
import { InterfaceTab } from "@/components/InterfaceTab";
import { AddressRow, Row } from "@/components/Plan";
import { ReadConsole } from "@/components/ReadConsole";
import { describe } from "@/errors";
import type { IntentOptions, Output } from "@/intent";
import { useBunker, useConnectedWallet, useImplementationVersion } from "@/queries";

export type Tab = "try" | "interface" | "implementation";

interface Props {
  tab: Tab;
  request: object;
  requestKey: string;
  options: IntentOptions;
  onOptions: (options: IntentOptions) => void;
  listed: ListedInterface | null;
  implementation: ListedImplementation | null;
  /// The selected implementation's recipe, as the service matched it.
  recipe: Recipe | null;
  /// The interface reads chain state, so the run reads and signs nothing.
  read: boolean;
  organizations: Registry["organizations"];
  wallets: Wallet[];
  output: Output;
  tamper: boolean;
  malicious: boolean;
  onMalicious: (malicious: boolean) => void;
  ready: boolean;
  onTab: (tab: Tab) => void;
  onOutput: (output: Output) => void;
  onTamper: (tamper: boolean) => void;
  onSent: (signature: string) => void;
}

const TABS: { key: Tab; label: string }[] = [
  { key: "try", label: "Try it" },
  { key: "interface", label: "Interface" },
  { key: "implementation", label: "Implementation" },
];

export function SidePanel(props: Props) {
  return (
    <section className="side-panel">
      <div className="ph-tabs side-tabs">
        {TABS.map((tab) => (
          <button
            type="button"
            key={tab.key}
            className={`ph-tab ${props.tab === tab.key ? "active" : ""}`}
            onClick={() => props.onTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* The run stays mounted under the other tabs, so a look at a document keeps it. */}
      <div className="side-body" hidden={props.tab !== "try"}>
        <TryTab {...props} />
      </div>
      {props.tab !== "try" && (
        <div className="side-body">
          {props.tab === "interface" ? (
            <InterfaceTab listed={props.listed} organizations={props.organizations} />
          ) : (
            <ImplementationTab
              implementation={props.implementation}
              organizations={props.organizations}
            />
          )}
        </div>
      )}
    </section>
  );
}

function TryTab(props: Props) {
  if (props.read)
    return <ReadConsole key={props.requestKey} request={props.request} ready={props.ready} />;

  return <WriteTab {...props} />;
}

function WriteTab(props: Props) {
  const connected = useConnectedWallet();
  const bunker = useBunker().data ?? null;
  const viaBunker =
    connected !== null && bunker !== null && spendsFrom(props.request, bunker.vault);

  return (
    <>
      {viaBunker ? (
        <BunkerConsole
          key={props.requestKey}
          request={props.request}
          owner={connected.account.address}
          ready={props.ready}
          wallets={props.wallets}
          onSent={props.onSent}
        />
      ) : (
        <Console
          key={props.requestKey}
          request={props.request}
          recipe={props.recipe}
          tamper={props.tamper}
          ready={props.ready}
          wallets={props.wallets}
          onSent={props.onSent}
        />
      )}
      <Attacks {...props} />
      <Options {...props} />
    </>
  );
}

function Switch(props: {
  label: string;
  sub: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="switch-row">
      <span>
        <span className="switch-label">{props.label}</span>
        <span className="section-sub">{props.sub}</span>
      </span>
      <span className="toggle">
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        <span className="toggle-track" />
        <span className="toggle-thumb" />
      </span>
    </label>
  );
}

/// Switches that attack a plan. Each one ends in a refusal that the run shows.
function Attacks(props: Props) {
  const attackable = props.recipe !== "shielded" && props.recipe !== "flow";

  if (!attackable && props.recipe !== "remote") return null;

  return (
    <div className="attacks">
      <div className="section-title">Try to break it</div>
      {props.recipe === "remote" && (
        <Switch
          label="Malicious endpoint"
          sub="The Jupiter wrapper also approves an attacker for your tokens."
          checked={props.malicious}
          onChange={props.onMalicious}
        />
      )}
      {attackable && (
        <Switch
          label="Tamper with the transaction"
          sub="The service changes one byte after it plans."
          checked={props.tamper}
          onChange={props.onTamper}
        />
      )}
    </div>
  );
}

/// What the chain checks and what the plan returns. Each one is a field of the request.
function Options(props: Props) {
  const frozen = props.recipe === "remote transaction";
  const check = (key: "verifyIntent" | "assertions") => (checked: boolean) =>
    props.onOptions({ ...props.options, [key]: checked });

  return (
    <details className="options">
      <summary>Request options</summary>
      <Switch
        label="verify_intent"
        sub="The chain rebuilds the instructions from the registry."
        checked={props.options.verifyIntent}
        onChange={check("verifyIntent")}
      />
      <Switch
        label="Lighthouse assertions"
        sub="The chain asserts each guarantee after the instructions."
        checked={props.options.assertions}
        onChange={check("assertions")}
      />
      {!frozen && (
        <Switch
          label="Instructions only"
          sub="You compile the transaction yourself."
          checked={props.output === "instructions"}
          onChange={(checked) => props.onOutput(checked ? "instructions" : "transaction")}
        />
      )}
    </details>
  );
}

/// The default address means that the index follows its organization's authority.
const FOLLOWS_ORGANIZATION = "11111111111111111111111111111111";

function ImplementationTab({
  implementation,
  organizations,
}: {
  implementation: ListedImplementation | null;
  organizations: Registry["organizations"];
}) {
  const read = useImplementationVersion(implementation?.id ?? null, implementation?.shown ?? null);
  const published = read.data ?? null;

  if (implementation === null) {
    return <div className="section-sub">Select an implementation to see its definition.</div>;
  }

  const organization = organizations.find((listed) => listed.name === implementation.organization);
  const follows =
    implementation.updateAuthority === FOLLOWS_ORGANIZATION && organization !== undefined;

  return (
    <>
      <div>
        <div className="section-title">{implementation.id}</div>
        <div className="section-sub">
          {implementation.shown} · {published?.document.cluster ?? "unknown cluster"} ·{" "}
          {published === null ? "unknown" : recipeOf(published.document)} recipe ·{" "}
          {implementation.approved ? "approved" : "unapproved"}
        </div>
      </div>
      <div className="data-rows">
        <AddressRow label="Index" address={implementation.address} />
        <AddressRow
          label="Update authority"
          address={follows ? organization.authority : implementation.updateAuthority}
          sub={follows ? `the authority of ${implementation.organization}` : undefined}
        />
        {implementation.versions.map((entry) => (
          <Row
            key={entry.version}
            label={`Version ${entry.version}`}
            value={`${CHECKED[entry.tier] ?? "unknown checks"}, ${entry.removed ? "removed" : entry.approved ? "approved" : "not approved"}`}
          />
        ))}
      </div>
      {published !== null ? (
        <>
          <div className="section-sub">
            The implementation as the service decompiles it from the registry, in the format of{" "}
            <code>intents/definitions</code>.
          </div>
          <Code text={JSON.stringify(published.document, null, 2)} />
          <div className="section-sub">
            The document as the registry holds it, {atob(published.bytes).length} bytes.
          </div>
          <Code text={hexDump(published.bytes)} />
        </>
      ) : (
        <div className="section-sub">
          {read.error === null ? "Reading the version…" : describe(read.error)}
        </div>
      )}
    </>
  );
}

/// What the chain checks of an implementation, by the registry's trust tier.
const CHECKED: Record<number, string> = {
  1: "instructions rebuilt onchain",
  2: "guarantees checked onchain",
  3: "only simulated",
};
