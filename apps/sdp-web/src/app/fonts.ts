import localFont from "next/font/local";

// The design's faces, from the design-tokens package so a Storybook loads the same files.
// tokens.css reads the two variables on :root, so every document sets its text in them: the root
// layout's and the global error page's, which replaces it.
const seasonSans = localFont({
  src: [
    {
      path: "../../../../packages/sdp-design-tokens/src/assets/fonts/SeasonSans-Regular.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "../../../../packages/sdp-design-tokens/src/assets/fonts/SeasonSans-Medium.woff2",
      weight: "500",
      style: "normal",
    },
  ],
  variable: "--font-season-sans",
  display: "swap",
});

const geistMono = localFont({
  src: "../../../../packages/sdp-design-tokens/src/assets/fonts/GeistMono-Variable-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--font-geist-mono",
  display: "swap",
  // Few pages set code on their first screen; those fetch it when they do.
  preload: false,
});

/** The classes that set both faces' variables, for a document's `<html>`. */
export const APP_FONT_VARIABLES = `${seasonSans.variable} ${geistMono.variable}`;
