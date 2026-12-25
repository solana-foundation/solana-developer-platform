import Image from "next/image";
import { type Logo, SDP_BUILDERS, SOLANA_BUILDERS } from "./builders";
import styles from "./hero.module.css";

function LogoBlock({ label, logos }: { label: string; logos: readonly Logo[] }) {
  return (
    <li className={styles.logocell}>
      <p className={styles.logoLabel}>{label}</p>
      <ul className={styles.logoRow}>
        {logos.map((logo) => (
          <li key={logo.name}>
            <Image
              className={styles.logo}
              src={logo.src}
              alt={logo.name}
              width={logo.width}
              height={logo.height}
              // the logo wall sits in the first viewport, so never defer it
              loading="eager"
              unoptimized
              style={{ height: logo.height }}
            />
          </li>
        ))}
      </ul>
    </li>
  );
}

/** The logo wall along the hero's floor: who builds with SDP, and who builds on Solana. */
export function HeroLogos({
  withSdpLabel,
  onSolanaLabel,
}: {
  withSdpLabel: string;
  onSolanaLabel: string;
}) {
  return (
    <ul className={styles.logobar}>
      <LogoBlock label={withSdpLabel} logos={SDP_BUILDERS} />
      <LogoBlock label={onSolanaLabel} logos={SOLANA_BUILDERS} />
    </ul>
  );
}
