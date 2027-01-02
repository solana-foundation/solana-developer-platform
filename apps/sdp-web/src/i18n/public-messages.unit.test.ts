import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getMessages } from "./messages";
import { joinMessages, publicMessages, sessionMessages } from "./public-messages";

const SRC = fileURLToPath(new URL("..", import.meta.url));

/** A module's own imports, static and dynamic. A type-only import brings no code. */
const IMPORT = /(?:^(?:import|export)(?! type\b)[^;"]*?from |^import |\bimport\()"([^"]+)"/gm;

/** The pages outside the `(session)` layout. */
function publicPages(): string[] {
  return readdirSync(`${SRC}app`, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === "page.tsx" && !file.startsWith("(session)"))
    .map((file) => `${SRC}app/${file}`);
}

/** The file an import names, or undefined for a package. */
function resolve(importer: string, specifier: string): string | undefined {
  if (!/^(@\/|\.)/.test(specifier)) return undefined;
  const base = specifier.startsWith("@/")
    ? `${SRC}${specifier.slice(2)}`
    : path.resolve(path.dirname(importer), specifier);
  return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((extension) => `${base}${extension}`)
    .find((file) => existsSync(file) && statSync(file).isFile());
}

/** Every module `page` runs in the browser: its client components and all that they import. */
function browserModules(page: string): Set<string> {
  const visited = new Set<string>();
  const browser = new Set<string>();
  const visit = (file: string, importedInBrowser: boolean) => {
    const source = readFileSync(file, "utf8");
    const inBrowser = importedInBrowser || source.startsWith('"use client"');
    if (browser.has(file) || (visited.has(file) && !inBrowser)) return;
    (inBrowser ? browser : visited).add(file);
    for (const [, specifier = ""] of source.matchAll(IMPORT)) {
      const imported = resolve(file, specifier);
      if (imported && /\.tsx?$/.test(imported)) visit(imported, inBrowser);
    }
  };
  visit(page, false);
  return browser;
}

/** The modules among `files` that call `hook`, as paths under `src`. */
function callersOf(hook: string, files: Set<string>): string[] {
  return [...files]
    .filter((file) => file !== `${SRC}i18n/provider.tsx`)
    .filter((file) => new RegExp(`\\b${hook}\\(`).test(readFileSync(file, "utf8")))
    .map((file) => file.slice(SRC.length));
}

/** The path of every text in a part of the catalog. */
function textPaths(messages: object, prefix = ""): string[] {
  return Object.entries(messages).flatMap(([key, value]) =>
    typeof value === "object" ? textPaths(value, `${prefix}${key}.`) : `${prefix}${key}`
  );
}

describe("the two parts of the catalog", () => {
  it("make the whole of it, with no text in both", () => {
    const catalog = getMessages("en");
    const root = publicMessages(catalog);
    const session = sessionMessages(catalog);

    expect(joinMessages(root, session)).toEqual(catalog);
    const sent = [...textPaths(root), ...textPaths(session)];
    expect(sent).toHaveLength(textPaths(catalog).length);
  });
});

describe("a public page's browser code", () => {
  it("reads its text through usePublicTranslations, whose keys are the ones it is sent", () => {
    const files = new Set(publicPages().flatMap((page) => [...browserModules(page)]));
    // A scan that found no text at all would pass: the two landing pages alone read it in more.
    expect(callersOf("usePublicTranslations", files).length).toBeGreaterThan(8);

    // `useTranslations` takes any key, and one outside `publicMessages` breaks the page in the
    // browser. Switch the module to `usePublicTranslations`, or pass the text down from the server.
    expect(callersOf("useTranslations", files)).toEqual([]);
  });
});
