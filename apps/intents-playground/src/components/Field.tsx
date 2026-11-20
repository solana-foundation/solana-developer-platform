// Labelled form controls that several cards share.

import type { Wallet } from "@/api";

interface FieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}

export function TextField(props: FieldProps) {
  return (
    <>
      <label className="input-lbl" htmlFor={props.id}>
        {props.label}
      </label>
      <input
        id={props.id}
        className="input"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </>
  );
}

/// A choice of a wallet by its address.
export function WalletSelect(props: FieldProps & { wallets: Wallet[] }) {
  return (
    <div className="f-col">
      <label className="input-lbl" htmlFor={props.id}>
        {props.label}
      </label>
      <select
        id={props.id}
        className="select"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.wallets.map((wallet) => (
          <option key={wallet.address} value={wallet.address}>
            {wallet.name}
          </option>
        ))}
      </select>
    </div>
  );
}
