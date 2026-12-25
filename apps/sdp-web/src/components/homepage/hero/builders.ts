export type Logo = { name: string; src: string; width: number; height: number };

/*
 * Who builds with SDP and who builds on Solana, each mark at its own set height, its width from the
 * SVG's own proportions. Apart from the logo wall, so the Earn page reads the list without loading
 * the homepage's first screen.
 */

export const SDP_BUILDERS = [
  { name: "Mastercard", src: "/homepage/logos/mastercard.svg", width: 142, height: 29 },
  { name: "Western Union", src: "/homepage/logos/westernunion-b.svg", width: 191, height: 22 },
  { name: "Worldpay", src: "/homepage/logos/worldpay.svg", width: 89, height: 20 },
] as const satisfies readonly Logo[];

export const SOLANA_BUILDERS: readonly Logo[] = [
  { name: "PayPal", src: "/homepage/logos/paypal.svg", width: 73, height: 25 },
  { name: "Visa", src: "/homepage/logos/visa.svg", width: 55, height: 18 },
  { name: "DTCC", src: "/homepage/logos/dtcc.svg", width: 76, height: 17 },
  { name: "State Street", src: "/homepage/logos/statestreet.svg", width: 87, height: 24 },
];
