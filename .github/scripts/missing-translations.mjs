import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LOCALE_NAME = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*$/;
const MARKUP_TAG = /<\/?[A-Za-z][^>]*>/g;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRelativePath(value) {
  return value.split(path.sep).join("/");
}

function readJson(filePath) {
  const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(value)) {
    throw new Error(`Expected a JSON object in ${filePath}`);
  }
  return value;
}

export function loadTranslationGuidance(guidanceFile) {
  if (!guidanceFile || !fs.existsSync(guidanceFile)) {
    return {};
  }
  return readJson(guidanceFile);
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function listJsonFiles(directory) {
  if (!fs.existsSync(directory)) {
    return [];
  }

  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listJsonFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

function catalogFiles(messagesDir, locale) {
  const rootFile = path.join(messagesDir, `${locale}.json`);
  const localeDirectory = path.join(messagesDir, locale);
  return [...(fs.existsSync(rootFile) ? [rootFile] : []), ...listJsonFiles(localeDirectory)];
}

function relativeCatalogPath(messagesDir, filePath) {
  return normalizeRelativePath(path.relative(messagesDir, filePath));
}

function localeCatalogPath(sourceRelativePath, locale, sourceLocale) {
  if (sourceRelativePath === `${sourceLocale}.json`) {
    return `${locale}.json`;
  }

  return `${locale}/${sourceRelativePath.slice(`${sourceLocale}/`.length)}`;
}

function availableLocales(messagesDir, sourceLocale) {
  if (!fs.existsSync(messagesDir)) {
    return [];
  }

  const locales = new Set();
  for (const entry of fs.readdirSync(messagesDir, { withFileTypes: true })) {
    const locale = entry.isDirectory() ? entry.name : path.parse(entry.name).name;
    if (locale !== sourceLocale && LOCALE_NAME.test(locale)) {
      locales.add(locale);
    }
  }
  return [...locales].sort();
}

const directory = "apps/sdp-web/messages";

const manifest = ".github/.release-please-manifest.json";

function catalogBlobs(repoRoot, ref) {
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot });
  const files = new Map();
  const tree = git("ls-tree", "-r", "-z", ref, "--", directory, manifest);
  for (const line of tree.toString().split("\0")) {
    const match = /^100644 blob ([a-f0-9]+)\t(.+)$/.exec(line);
    if (match) {
      files.set(match[2], match[1]);
    }
  }
  return files;
}

// Derive the allowlist from main's tracked catalogs, independently of the
// release branch, the working tree, the agent response and the handoff file.
function translationTargets(main) {
  const locales = new Set();
  const sources = [];
  for (const file of main.keys()) {
    if (!file.startsWith(`${directory}/`) || !file.endsWith(".json")) continue;
    const relative = file.slice(directory.length + 1);
    const locale = relative.split("/")[0].replace(/\.json$/, "");
    if (locale === "en") sources.push(relative);
    else if (LOCALE_NAME.test(locale)) locales.add(locale);
  }
  const targets = new Map();
  for (const source of sources) {
    for (const locale of locales) {
      const target = localeCatalogPath(source, locale, "en");
      targets.set(`${directory}/${target}`, `${directory}/${source}`);
    }
  }
  return targets;
}

function catalogAddition(file, contents) {
  const catalog = JSON.parse(contents.toString("utf8"));
  if (!isRecord(catalog)) throw new Error(`Expected a JSON catalog at ${file}`);
  flattenCatalog(catalog);
  return { path: file, contents: contents.toString("base64") };
}

export function translationCommitAdditions(repoRoot, files) {
  const targets = translationTargets(catalogBlobs(repoRoot, "HEAD"));
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  return files.map((file) => {
    if (!targets.has(file)) throw new Error(`Refusing non-catalog destination: ${file}`);
    const absolute = path.join(repoRoot, file);
    // Never reopen the path after validation. A FIFO must not block the
    // publisher before it can check that the descriptor is a regular file.
    const fd = fs.openSync(absolute, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      // On the Linux runner check the opened file's path, including parents.
      const resolved =
        process.platform === "linux"
          ? fs.readlinkSync(`/proc/self/fd/${fd}`)
          : fs.realpathSync(absolute);
      if (resolved !== absolute || !fs.fstatSync(fd).isFile()) {
        throw new Error(`Expected a regular catalog file at ${file}`);
      }
      return catalogAddition(file, fs.readFileSync(fd));
    } finally {
      fs.closeSync(fd);
    }
  });
}

// Keep scripts, guidance and English on main. Never check out or execute
// release-branch code, even when retrying an older job against a newer PR.
export function restoreReleaseCatalogs(repoRoot, releaseRef) {
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot });
  const targets = translationTargets(catalogBlobs(repoRoot, "HEAD"));
  const diff = git("diff", "--raw", "-z", "--no-renames", "HEAD", releaseRef, "--", directory);
  const records = diff.toString().split("\0");
  const files = [];
  for (let i = 0; i < records.length - 1; i += 2) {
    const file = records[i + 1];
    const mode = records[i].split(" ")[1];
    if (mode !== "100644" || !targets.has(file)) {
      throw new Error(`Unexpected release catalog change: ${file}`);
    }
    files.push(file);
  }
  if (files.length > 0) git("restore", "--source", releaseRef, "--", ...files);
}

// Release preparation replaces the branch on every push to main. Keep a
// previously translated file only while both inputs (English and the locale
// on main) are unchanged. The translation job still validates every entry.
export function releaseCatalogAdditions({ repoRoot, releaseBranch }) {
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot });
  const ref = `refs/remotes/origin/${releaseBranch}`;
  // biome-ignore lint/security/noSecrets: Git format atom for the previous release commit ID.
  const previous = git("for-each-ref", "--format", "%(objectname)", ref).toString().trim();
  if (!previous) {
    return [];
  }

  const base = catalogBlobs(repoRoot, git("merge-base", "HEAD", previous).toString().trim());
  const main = catalogBlobs(repoRoot, "HEAD");
  if (base.get(manifest) !== main.get(manifest)) {
    return []; // The previous release was already published.
  }
  const release = catalogBlobs(repoRoot, previous);
  const additions = [];
  for (const [target, source] of translationTargets(main)) {
    if (!main.has(source) || main.get(source) !== release.get(source)) continue;
    const blob = release.get(target);
    if (blob && blob !== main.get(target) && main.get(target) === base.get(target)) {
      additions.push(catalogAddition(target, git("cat-file", "blob", blob)));
    }
  }
  return additions;
}

export function flattenCatalog(value, prefix = "", result = new Map()) {
  if (typeof value === "string") {
    result.set(prefix, value);
    return result;
  }

  if (!isRecord(value)) {
    throw new Error(`Catalog value at ${prefix || "<root>"} must be an object or string`);
  }

  for (const [key, child] of Object.entries(value)) {
    const childPrefix = prefix ? `${prefix}.${key}` : key;
    flattenCatalog(child, childPrefix, result);
  }
  return result;
}

function setCatalogValue(catalog, key, value, { overwrite = false } = {}) {
  const segments = key.split(".");
  let target = catalog;
  for (const segment of segments.slice(0, -1)) {
    const current = target[segment];
    if (current === undefined) {
      target[segment] = {};
    } else if (!isRecord(current)) {
      throw new Error(`Cannot add ${key}: ${segment} is not an object`);
    }
    target = target[segment];
  }

  const leaf = segments.at(-1);
  if (target[leaf] !== undefined && !overwrite) {
    throw new Error(`Refusing to overwrite existing translation ${key}`);
  }
  target[leaf] = value;
}

/**
 * Reasons validateCatalogs would reject an already-committed translation.
 *
 * Every defect listed here has to be repairable by collectMissingTranslations,
 * otherwise the catalog wedges: the validator rejects a key the collector never
 * queues, and no run can ever produce a clean tree. Keep the two in step.
 *
 * @returns {string[]} Empty when the existing translation is acceptable.
 */
function translationDefects({ locale, key, source, translation, guidance }) {
  const defects = [];

  try {
    const sourceTokens = extractPlaceholderTokens(source);
    const translationTokens = extractPlaceholderTokens(translation);
    if (sourceTokens.join("\u0000") !== translationTokens.join("\u0000")) {
      defects.push("placeholder mismatch");
    }
  } catch {
    // Unparseable ICU in the committed value is itself a defect worth redoing.
    defects.push("malformed ICU");
  }

  if (terminologyErrors({ locale, entries: [{ key, value: translation }], guidance }).length > 0) {
    defects.push("terminology");
  }

  return defects;
}

export function collectMissingTranslations({ messagesDir, sourceLocale = "en", guidance = {} }) {
  const sourceFiles = catalogFiles(messagesDir, sourceLocale);
  if (sourceFiles.length === 0) {
    throw new Error(`No ${sourceLocale} catalog found under ${messagesDir}`);
  }

  const locales = availableLocales(messagesDir, sourceLocale);
  const missing = [];

  for (const locale of locales) {
    for (const sourceFile of sourceFiles) {
      const sourceRelativePath = relativeCatalogPath(messagesDir, sourceFile);
      const targetRelativePath = localeCatalogPath(sourceRelativePath, locale, sourceLocale);
      const targetFile = path.join(messagesDir, targetRelativePath);
      const sourceCatalog = readJson(sourceFile);
      const targetCatalog = fs.existsSync(targetFile) ? readJson(targetFile) : {};
      const sourceLeaves = flattenCatalog(sourceCatalog);
      const targetLeaves = flattenCatalog(targetCatalog);
      const sourceEntries = [...sourceLeaves.entries()];

      for (const [entryIndex, [key, source]] of sourceEntries.entries()) {
        // A key needs work when it is absent, or when the value that is already
        // committed is one validateCatalogs would reject. Without the second
        // case a source string whose placeholders changed is invisible here and
        // fatal there, which wedges every future run.
        const existing = targetLeaves.get(key);
        const defects =
          existing === undefined
            ? []
            : translationDefects({ locale, key, source, translation: existing, guidance });

        if (existing === undefined || defects.length > 0) {
          const namespace = key.includes(".") ? key.slice(0, key.lastIndexOf(".")) : "<root>";
          const nearby = sourceEntries
            .map(([nearbyKey, nearbySource], nearbyIndex) => ({
              key: nearbyKey,
              source: nearbySource,
              translation: targetLeaves.get(nearbyKey),
              distance: Math.abs(nearbyIndex - entryIndex),
              namespace: nearbyKey.includes(".")
                ? nearbyKey.slice(0, nearbyKey.lastIndexOf("."))
                : "<root>",
            }))
            .filter((entry) => entry.key !== key && entry.namespace === namespace)
            .sort((left, right) => left.distance - right.distance)
            .slice(0, 6)
            .sort(
              (left, right) =>
                sourceEntries.findIndex(([key]) => key === left.key) -
                sourceEntries.findIndex(([key]) => key === right.key)
            )
            .map(({ key: nearbyKey, source: nearbySource, translation }) => ({
              key: nearbyKey,
              source: nearbySource,
              translation,
            }));

          missing.push({
            locale,
            sourceFile: sourceRelativePath,
            targetFile: targetRelativePath,
            key,
            source,
            // stale entries already hold a value, so applying them has to
            // overwrite rather than refuse.
            stale: existing !== undefined,
            defects,
            context: {
              namespace,
              nearby,
            },
          });
        }
      }
    }
  }

  return {
    locales,
    sourceFiles: sourceFiles.map((file) => relativeCatalogPath(messagesDir, file)),
    missing,
  };
}

function localePromptConfig(guidance, locale) {
  const general = guidance?.default ?? {};
  const localeConfig = guidance?.locales?.[locale] ?? {};
  return {
    context: {
      general: general.context ?? {},
      locale: localeConfig.context ?? {},
    },
    instructions: {
      general: general.instructions ?? [],
      locale: localeConfig.instructions ?? [],
      terminology: localeConfig.terminology ?? [],
    },
  };
}

function terminologyErrors({ locale, entries, guidance }) {
  const rules = guidance?.locales?.[locale]?.forbiddenTerms ?? [];
  const errors = [];

  for (const { key, value } of entries) {
    for (const rule of rules) {
      if (!isRecord(rule) || typeof rule.pattern !== "string") {
        continue;
      }
      const expression = new RegExp(rule.pattern, rule.flags ?? "iu");
      if (expression.test(value)) {
        errors.push(
          `${locale}:${key} uses discouraged "${rule.label ?? rule.pattern}"; use ${rule.preferred}`
        );
      }
    }
  }

  return errors;
}

export function validateTerminology({ locale, entries, guidance }) {
  const errors = terminologyErrors({ locale, entries, guidance });
  if (errors.length > 0) {
    throw new Error(`Translation terminology validation failed:\n${errors.join("\n")}`);
  }
}

function validateCatalogFile({
  sourceFile,
  targetFile,
  locale,
  targetRelativePath,
  guidance,
  allowMissing = false,
}) {
  const sourceCatalog = readJson(sourceFile);
  const targetCatalog = fs.existsSync(targetFile) ? readJson(targetFile) : {};
  const sourceLeaves = flattenCatalog(sourceCatalog);
  const targetLeaves = flattenCatalog(targetCatalog);
  const errors = [];

  if (!allowMissing) {
    for (const key of sourceLeaves.keys()) {
      if (!targetLeaves.has(key)) {
        errors.push(`${locale}/${targetRelativePath}: missing ${key}`);
      }
    }
  }

  // Deliberately the same predicate collectMissingTranslations queues on, and
  // deliberately keyed off the source catalog. Anything rejected here is
  // therefore something the collector hands to Eve on the next run, so a
  // rejection can never become permanent. One consequence worth knowing:
  // orphaned target keys (no longer present in en) are ignored rather than
  // failed, because no source string exists to retranslate them from.
  for (const [key, source] of sourceLeaves) {
    const translation = targetLeaves.get(key);
    if (translation === undefined) {
      continue;
    }
    for (const defect of translationDefects({ locale, key, source, translation, guidance })) {
      errors.push(`${locale}/${targetRelativePath}: ${defect} for ${key}`);
    }
  }

  return errors;
}

/**
 * @param {object} options
 * @param {boolean} [options.allowMissing] Skip "missing key" errors and report
 *   only drift (placeholder or terminology defects) in values that do exist.
 *   Use after a partially successful sync, where an untranslated key is a
 *   backlog measurement rather than a fault.
 */
export function validateCatalogs({
  messagesDir,
  sourceLocale = "en",
  guidance = {},
  allowMissing = false,
}) {
  const sourceFiles = catalogFiles(messagesDir, sourceLocale);
  const locales = availableLocales(messagesDir, sourceLocale);
  const errors = [];

  for (const locale of locales) {
    for (const sourceFile of sourceFiles) {
      const sourceRelativePath = relativeCatalogPath(messagesDir, sourceFile);
      const targetRelativePath = localeCatalogPath(sourceRelativePath, locale, sourceLocale);
      errors.push(
        ...validateCatalogFile({
          sourceFile,
          targetFile: path.join(messagesDir, targetRelativePath),
          locale,
          targetRelativePath,
          guidance,
          allowMissing,
        })
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Translation validation failed:\n${errors.join("\n")}`);
  }
}

export function extractPlaceholderTokens(value) {
  const tokens = [];

  function findClosingBrace(text, start) {
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
      if (text[index] === "{") {
        depth += 1;
      } else if (text[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          return index;
        }
      }
    }
    throw new Error(`Unclosed ICU expression in catalog value: ${value}`);
  }

  function splitTopLevel(content) {
    const parts = [];
    let start = 0;
    let depth = 0;
    for (let index = 0; index < content.length; index += 1) {
      if (content[index] === "{") {
        depth += 1;
      } else if (content[index] === "}") {
        depth -= 1;
      } else if (content[index] === "," && depth === 0) {
        parts.push(content.slice(start, index).trim());
        start = index + 1;
      }
    }
    parts.push(content.slice(start).trim());
    return parts;
  }

  function scan(text) {
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== "{") {
        continue;
      }
      const end = findClosingBrace(text, index);
      addExpression(text.slice(index + 1, end));
      index = end;
    }
  }

  function addExpression(content) {
    const parts = splitTopLevel(content);
    const name = parts[0];
    if (!name) {
      throw new Error(`Empty ICU expression in catalog value: ${value}`);
    }
    tokens.push(`placeholder:${name}`);

    if (parts.length < 2) {
      return;
    }

    const type = parts[1];
    tokens.push(`format:${type}`);
    if (!["plural", "select", "selectordinal"].includes(type)) {
      tokens.push(`format-style:${parts.slice(2).join(",")}`);
      scan(parts.slice(2).join(","));
      return;
    }

    const options = parts.slice(2).join(",");
    for (let index = 0; index < options.length; index += 1) {
      if (/\s/.test(options[index])) {
        continue;
      }
      const selectorStart = index;
      while (index < options.length && !/\s|\{/.test(options[index])) {
        index += 1;
      }
      const selector = options.slice(selectorStart, index);
      while (index < options.length && /\s/.test(options[index])) {
        index += 1;
      }
      if (options[index] !== "{") {
        throw new Error(`Malformed ICU option in catalog value: ${value}`);
      }
      const branchEnd = findClosingBrace(options, index);
      tokens.push(`selector:${selector}`);
      scan(options.slice(index + 1, branchEnd));
      index = branchEnd;
    }
  }

  tokens.push(...[...value.matchAll(MARKUP_TAG)].map(([tag]) => `markup:${tag}`));
  scan(value);
  return tokens.sort();
}

function validateAgentTranslations(entries, translations, guidance) {
  const expected = new Map(
    entries.map((entry) => [`${entry.sourceFile}\u0000${entry.key}`, entry])
  );
  const seen = new Set();
  const result = [];

  for (const translation of translations) {
    if (!isRecord(translation)) {
      throw new Error("Translation agent returned a non-object item");
    }

    const { file, key, translation: value } = translation;
    if (typeof file !== "string" || typeof key !== "string") {
      throw new Error("Translation agent returned an invalid file or key");
    }
    const entry = expected.get(`${file}\u0000${key}`);
    if (!entry) {
      throw new Error(`Translation agent returned an unexpected key: ${file}:${key}`);
    }
    if (seen.has(`${file}\u0000${key}`)) {
      throw new Error(`Translation agent returned a duplicate key: ${file}:${key}`);
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`Translation agent returned an empty translation: ${file}:${key}`);
    }

    const sourceTokens = extractPlaceholderTokens(entry.source);
    const translationTokens = extractPlaceholderTokens(value);
    if (sourceTokens.join("\u0000") !== translationTokens.join("\u0000")) {
      throw new Error(`Translation agent changed placeholders: ${file}:${key}`);
    }

    seen.add(`${file}\u0000${key}`);
    result.push({ ...entry, value });
  }

  if (seen.size !== expected.size) {
    const missing = [...expected.keys()].filter((key) => !seen.has(key));
    throw new Error(`Translation agent omitted keys: ${missing.join(", ")}`);
  }

  for (const [locale, localeEntries] of Map.groupBy(result, (entry) => entry.locale)) {
    validateTerminology({
      locale,
      entries: localeEntries.map(({ key, value }) => ({ key, value })),
      guidance,
    });
  }

  return result;
}

function translationOutputSchema(entries) {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      translations: {
        type: "array",
        minItems: entries.length,
        maxItems: entries.length,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            file: {
              type: "string",
              enum: [...new Set(entries.map((entry) => entry.sourceFile))],
            },
            key: {
              type: "string",
              enum: [...new Set(entries.map((entry) => entry.key))],
            },
            translation: { type: "string", minLength: 1 },
          },
          required: ["file", "key", "translation"],
        },
      },
    },
    required: ["translations"],
  };
}

function parseAgentEvent(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(event)) {
    return undefined;
  }

  if (event.type === "session.failed" || event.type === "turn.failed") {
    throw new Error(`Translation agent failed: ${event.data?.message ?? "unknown error"}`);
  }
  if (event.type !== "result.completed") {
    return undefined;
  }

  const translations = event.data?.result?.translations;
  if (!Array.isArray(translations)) {
    throw new Error("Translation agent returned no structured translations");
  }
  return translations;
}

function parseAgentResult(body) {
  let completed;
  for (const line of body
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    const translations = parseAgentEvent(line);
    if (translations !== undefined) {
      completed = translations;
      break;
    }
  }
  if (completed === undefined) {
    throw new Error("Translation agent returned no structured translations");
  }
  return completed;
}

async function readAgentResult(stream) {
  if (!stream.body || typeof stream.body.getReader !== "function") {
    return parseAgentResult(await stream.text());
  }

  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });

      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line) {
          continue;
        }

        const translations = parseAgentEvent(line);
        if (translations !== undefined) {
          await reader.cancel().catch(() => {});
          return translations;
        }
      }

      if (done) {
        const translations = parseAgentEvent(buffer.trim());
        if (translations !== undefined) {
          return translations;
        }
        break;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  throw new Error("Translation agent returned no structured translations");
}

async function requestTranslations({
  locale,
  entries,
  guidance,
  agentUrl,
  agentUsername,
  agentPassword,
  fetchImpl = fetch,
  maxRetries = 2,
}) {
  const endpoint = agentUrl.replace(/\/$/, "");
  const authorization = `Basic ${Buffer.from(`${agentUsername}:${agentPassword}`).toString("base64")}`;
  let retryFeedback;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const message = {
      targetLocale: locale,
      // Preserve the guidance envelope so a release remains compatible while
      // the independently deployed Eve prompt rolls forward.
      guidance: localePromptConfig(guidance, locale),
      translations: entries.map(({ sourceFile, key, source, context }) => ({
        file: sourceFile,
        key,
        source,
        context,
      })),
      outputShape: [{ file: "same file", key: "same key", translation: "translated value" }],
    };
    if (retryFeedback) {
      message.retryFeedback = {
        reason: retryFeedback,
        instruction: "Regenerate the full batch and correct the validation failure.",
      };
    }
    const body = {
      message: JSON.stringify(message),
      outputSchema: translationOutputSchema(entries),
    };

    try {
      const response = await fetchImpl(`${endpoint}/eve/v1/session`, {
        method: "POST",
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        throw new Error(`Translation agent returned HTTP ${response.status}`);
      }

      const session = await response.json();
      if (typeof session?.sessionId !== "string") {
        throw new Error("Translation agent did not return a session id");
      }

      const stream = await fetchImpl(
        `${endpoint}/eve/v1/session/${encodeURIComponent(session.sessionId)}/stream`,
        {
          headers: {
            Accept: "application/x-ndjson",
            Authorization: authorization,
          },
        }
      );
      if (!stream.ok) {
        throw new Error(`Translation agent stream returned HTTP ${stream.status}`);
      }

      const translations = await readAgentResult(stream);
      try {
        return validateAgentTranslations(entries, translations, guidance);
      } catch (error) {
        retryFeedback = error instanceof Error ? error.message : String(error);
        throw error;
      }
    } catch (error) {
      if (attempt >= maxRetries) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }

  throw new Error("Translation agent request failed");
}

export async function translateMissingEntries({
  missing,
  guidance = {},
  agentUrl,
  agentUsername,
  agentPassword,
  batchSize = 50,
  maxRetries = 2,
  fetchImpl = fetch,
}) {
  // A standalone tag (e.g. <your API key>) or ICU argument has no text
  // that may change. Keep it out of Eve's batch so translating it cannot
  // cause the other entries to be rejected.
  const translations = [];
  const byLocale = new Map();
  for (const entry of missing) {
    const { source } = entry;
    if (
      (source.match(MARKUP_TAG)?.[0] === source || /^\{[\w.-]+\}$/.test(source)) &&
      translationDefects({ ...entry, translation: source, guidance }).length === 0
    ) {
      translations.push({ ...entry, value: entry.source });
      continue;
    }
    const entries = byLocale.get(entry.locale) ?? [];
    entries.push(entry);
    byLocale.set(entry.locale, entries);
  }
  if (byLocale.size === 0) {
    return { translations, batches: 0, failures: [] };
  }
  if (!agentUrl) {
    throw new Error("TRANSLATION_AGENT_URL is required when translations are missing");
  }
  if (!agentUsername || !agentPassword) {
    throw new Error(
      "TRANSLATION_AGENT_USERNAME and TRANSLATION_AGENT_PASSWORD are required when translations are missing"
    );
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Translation batch size must be a positive integer");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error("Translation retry count must be a non-negative integer");
  }
  const failures = [];
  let batches = 0;

  for (const [locale, localeEntries] of byLocale) {
    for (let index = 0; index < localeEntries.length; index += batchSize) {
      const batch = localeEntries.slice(index, index + batchSize);
      batches += 1;
      try {
        translations.push(
          ...(await requestTranslations({
            locale,
            entries: batch,
            guidance,
            agentUrl,
            agentUsername,
            agentPassword,
            fetchImpl,
            maxRetries,
          }))
        );
      } catch (error) {
        // Eve is flaky at this scale and a batch can exhaust its retries. Losing
        // that batch costs one batch, so record it and keep going; aborting the
        // run here would throw away every batch already paid for.
        failures.push({
          locale,
          keys: batch.length,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return { translations, batches, failures };
}

export function applyTranslations({ messagesDir, translations }) {
  const byFile = new Map();
  for (const translation of translations) {
    const entries = byFile.get(translation.targetFile) ?? [];
    entries.push(translation);
    byFile.set(translation.targetFile, entries);
  }

  for (const [targetRelativePath, entries] of byFile) {
    const targetFile = path.join(messagesDir, targetRelativePath);
    const catalog = fs.existsSync(targetFile) ? readJson(targetFile) : {};
    for (const entry of entries) {
      setCatalogValue(catalog, entry.key, entry.value, { overwrite: entry.stale === true });
    }
    writeJson(targetFile, catalog);
  }
}

export function agentHost(agentUrl) {
  if (!agentUrl) {
    return "not configured";
  }
  try {
    return new URL(agentUrl).host;
  } catch {
    return "configured endpoint";
  }
}
