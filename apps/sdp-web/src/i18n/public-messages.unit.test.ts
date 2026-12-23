import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getMessages } from "@/i18n/messages";
import { publicMessages } from "@/i18n/public-messages";

const SRC = fileURLToPath(new URL("..", import.meta.url));

/** A module's own imports, static and dynamic. A type-only import brings no code. */
const IMPORT = /(?:^(?:import|export)(?! type\b)[^;"]*?from |^import |\bimport\()"([^"]+)"/gm;
/** A quoted catalog key, or the fixed start of one built in a template. */
const KEY = /"([A-Z]\w+(?:\.\w+)+)"|`([A-Z]\w+(?:\.\w+)*)\.\$\{/g;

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

/** A message catalog, or a branch of one. */
type Catalog = { readonly [key: string]: string | Catalog };

function has(catalog: Catalog, key: string): boolean {
  let found: string | Catalog | undefined = catalog;
  for (const segment of key.split(".")) {
    if (typeof found !== "object") return false;
    found = found[segment];
  }
  return found !== undefined;
}

describe("publicMessages", () => {
  it("holds every key a public page's browser code names", () => {
    const catalog = getMessages("en");
    const files = new Set(publicPages().flatMap((page) => [...browserModules(page)]));
    const named = [...files].flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(KEY)]
        .map(([, key, start = ""]) => key ?? start)
        .filter((key) => has(catalog, key))
        .map((key) => ({ key, file: file.slice(SRC.length) }))
    );
    // A scan that found nothing would pass: the two landing pages alone name more keys than this.
    expect(named.length, "keys found").toBeGreaterThan(50);

    // A key missing here breaks the page in the browser. Add it to `publicMessages`, or have the
    // server component pass the text down.
    const sent = publicMessages(catalog);
    expect(named.filter(({ key }) => !has(sent, key))).toEqual([]);
  });
});
