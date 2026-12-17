import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCommitOnBranch } from "../.github/scripts/github-commit-on-branch.mjs";
import {
  applyTranslations,
  collectMissingTranslations,
  extractPlaceholderTokens,
  releaseCatalogAdditions,
  restoreReleaseCatalogs,
  translateMissingEntries,
  translationCommitAdditions,
  validateCatalogs,
  validateTerminology,
} from "../.github/scripts/missing-translations.mjs";

// The orchestration script runs a release on import unless told not to, and it
// reads its GitHub context at import time.
process.env.TRANSLATION_SCRIPT_IMPORT_ONLY = "1";
process.env.GITHUB_REPOSITORY = "solana-foundation/solana-developer-platform";
process.env.GITHUB_SERVER_URL = "https://github.com";
const { failureMarkdown, failureReport, summaryMarkdown } = await import(
  "../.github/scripts/translate-missing.mjs"
);

const guidance = {
  default: {
    context: {
      product: "Solana Developer Platform",
      audience: "Web3 developers",
    },
    instructions: ["Translate meaning, not English word order."],
  },
  locales: {
    fr: {
      context: {
        localeName: "français (France)",
        convention: "Established Web3 terms are commonly retained in English.",
      },
      instructions: ["Address the user with vous."],
      terminology: [{ source: "token", preferred: "Token", avoid: "jeton" }],
      forbiddenTerms: [
        {
          label: "jeton / jetons",
          pattern: "\\bjetons?\\b",
          flags: "iu",
          preferred: "Token / Tokens",
        },
      ],
    },
  },
};

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createFixture() {
  const messagesDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdp-translations-"));
  writeJson(path.join(messagesDir, "en.json"), {
    Home: { title: "Hello {name}" },
  });
  writeJson(path.join(messagesDir, "en", "dashboard.json"), {
    Dashboard: { title: "Settings", save: "Save" },
  });
  writeJson(path.join(messagesDir, "fr.json"), {
    Home: { title: "Bonjour {name}" },
  });
  writeJson(path.join(messagesDir, "es", "dashboard.json"), {
    Dashboard: { title: "Ajustes", save: "Guardar" },
  });
  writeJson(path.join(messagesDir, "fr", "dashboard.json"), {
    Dashboard: { title: "Paramètres" },
  });
  return messagesDir;
}

function releaseFixture(t) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdp-release-")));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot });
  const commit = (message) => {
    git("add", ".");
    git("commit", "--no-gpg-sign", "-m", message);
  };
  const directory = "apps/sdp-web/messages";
  const manifest = path.join(repoRoot, ".github/.release-please-manifest.json");
  const catalog = (file, title) => writeJson(path.join(repoRoot, directory, file), { title });

  git("init", "-q", "-b", "main");
  git("config", "user.email", "release@example.test");
  git("config", "user.name", "Release test");
  writeJson(manifest, { ".": "1.0.0" });
  catalog("en.json", "Welcome");
  catalog("en/shared.json", "Settings");
  catalog("fr.json", "Bienvenue");
  commit("base");
  return { repoRoot, git, commit, directory, manifest, catalog };
}

test("translation publishing allows only regular localized JSON with an English counterpart", (t) => {
  const { repoRoot, directory, catalog } = releaseFixture(t);
  const publish = (file) => translationCommitAdditions(repoRoot, [file]);
  const allowed = `${directory}/fr.json`;
  assert.equal(publish(allowed)[0].path, allowed);
  for (const file of [
    "package.json",
    ".github/workflows/release-please.yml",
    `${directory}/en.json`,
    `${directory}/en/shared.json`,
    `${directory}/fr/../en.json`,
    `${directory}/fr/other.json`,
    `${directory}/fr/shared.ts`,
    `${directory}/xx/shared.json`,
  ]) {
    assert.throws(() => publish(file), /non-catalog/);
  }
  catalog("fr.json", 123);
  assert.throws(() => publish(allowed), /object or string/);
  fs.unlinkSync(path.join(repoRoot, allowed));
  fs.symlinkSync("en.json", path.join(repoRoot, allowed));
  assert.throws(() => publish(allowed), { code: "ELOOP" });
  fs.symlinkSync("en", path.join(repoRoot, directory, "fr"));
  assert.throws(() => publish(`${directory}/fr/shared.json`), /regular catalog/);
});

test("publishing reads the checked catalog even if its path is replaced", (t) => {
  const { repoRoot, directory, catalog } = releaseFixture(t);
  const file = `${directory}/fr.json`;
  const original = path.join(repoRoot, file);
  catalog("replacement.json", "Replacement");
  const fstat = fs.fstatSync;
  const check = t.mock.method(fs, "fstatSync", (fd) => {
    const stat = fstat(fd);
    fs.renameSync(path.join(repoRoot, directory, "replacement.json"), original);
    return stat;
  });
  const [addition] = translationCommitAdditions(repoRoot, [file]);
  assert.equal(check.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(original, "utf8")).title, "Replacement");
  assert.equal(JSON.parse(Buffer.from(addition.contents, "base64")).title, "Bienvenue");
});

test("restoring release data leaves trusted scripts untouched and rejects symlinks", (t) => {
  const { repoRoot, git, commit, catalog, directory } = releaseFixture(t);
  const file = path.join(repoRoot, directory, "fr.json");
  const script = path.join(repoRoot, ".github", "untrusted.mjs");
  git("switch", "-q", "-c", "release");
  catalog("fr.json", "Bonjour");
  fs.writeFileSync(script, "throw new Error()");
  commit("translations");
  fs.unlinkSync(file);
  fs.symlinkSync("en.json", file);
  commit("link");
  git("switch", "-q", "main");
  restoreReleaseCatalogs(repoRoot, "release^");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).title, "Bonjour");
  assert.equal(fs.existsSync(script), false);
  assert.throws(() => restoreReleaseCatalogs(repoRoot, "release"), /Unexpected release catalog/);
});

test("a release refresh keeps only catalogs with unchanged English and locale inputs", (t) => {
  const { repoRoot, git, commit, directory, manifest, catalog } = releaseFixture(t);
  const additions = () => releaseCatalogAdditions({ repoRoot, releaseBranch: "sdp/release-main" });
  assert.deepEqual(additions(), []);

  git("switch", "-q", "-c", "release");
  catalog("fr.json", "Bonjour");
  catalog("fr/shared.json", "Paramètres");
  catalog("fr/unrelated.json", "Ignored");
  commit("translations");
  git("update-ref", "refs/remotes/origin/sdp/release-main", "HEAD");
  git("switch", "-q", "main");
  const reused = additions();
  assert.deepEqual(
    reused.map((file) => file.path),
    [`${directory}/fr.json`, `${directory}/fr/shared.json`]
  );
  assert.deepEqual(JSON.parse(Buffer.from(reused[1].contents, "base64")), { title: "Paramètres" });

  catalog("fr.json", "Salut");
  commit("reviewed French");
  assert.deepEqual(additions(), [reused[1]]);
  catalog("en/shared.json", "Account settings");
  commit("changed English");
  assert.deepEqual(additions(), []);
  catalog("en/shared.json", "Settings");
  writeJson(manifest, { ".": "1.1.0" });
  commit("published");
  assert.deepEqual(additions(), []);
});

test("discovers locale catalogs and reports missing nested keys", () => {
  const messagesDir = createFixture();
  const inventory = collectMissingTranslations({ messagesDir });

  assert.deepEqual(inventory.locales, ["es", "fr"]);
  assert.deepEqual(
    inventory.missing.map(({ locale, targetFile, key, source }) => ({
      locale,
      targetFile,
      key,
      source,
    })),
    [
      { locale: "es", targetFile: "es.json", key: "Home.title", source: "Hello {name}" },
      { locale: "fr", targetFile: "fr/dashboard.json", key: "Dashboard.save", source: "Save" },
    ]
  );
  assert.deepEqual(inventory.missing[1].context, {
    namespace: "Dashboard",
    nearby: [
      {
        key: "Dashboard.title",
        source: "Settings",
        translation: "Paramètres",
      },
    ],
  });
});

test("applies only generated leaves and validates the complete catalogs", () => {
  const messagesDir = createFixture();
  const inventory = collectMissingTranslations({ messagesDir });

  applyTranslations({
    messagesDir,
    translations: inventory.missing.map((entry) => ({
      ...entry,
      value: entry.locale === "es" ? "Hola {name}" : "Enregistrer",
    })),
  });

  assert.doesNotThrow(() => validateCatalogs({ messagesDir }));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(messagesDir, "fr.json"))).Home.title,
    "Bonjour {name}"
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(messagesDir, "es.json"))).Home.title,
    "Hola {name}"
  );
});

test("allows stale locale keys after a source string is removed", () => {
  const messagesDir = createFixture();
  const inventory = collectMissingTranslations({ messagesDir });

  applyTranslations({
    messagesDir,
    translations: inventory.missing.map((entry) => ({
      ...entry,
      value: entry.locale === "es" ? "Hola {name}" : "Enregistrer",
    })),
  });
  fs.writeFileSync(path.join(messagesDir, "en", "dashboard.json"), "{}\n");

  assert.doesNotThrow(() => validateCatalogs({ messagesDir }));
});

test("standalone placeholders need no Eve session and cannot spoil a mixed batch", async () => {
  const entry = { locale: "es", sourceFile: "en/shared.json", targetFile: "es/shared.json" };
  const missing = [
    { ...entry, key: "SharedComponents.playgroundKeyPlaceholder", source: "<your API key>" },
    { ...entry, key: "count", source: "{count}" },
  ];
  const local = await translateMissingEntries({ missing });
  assert.equal(local.batches, 0);
  assert.deepEqual(
    local.translations,
    missing.map((item) => ({ ...item, value: item.source }))
  );

  const text = { ...entry, key: "title", source: "<b>Hello {name}</b>" };
  let request;
  const result = await translateMissingEntries({
    missing: [...missing, text],
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/eve/v1/session")) {
        request = JSON.parse(JSON.parse(options.body).message);
        return Response.json({ sessionId: "session-1" });
      }
      const translations = [
        { file: text.sourceFile, key: text.key, translation: "<b>Hola {name}</b>" },
      ];
      return Response.json({ type: "result.completed", data: { result: { translations } } });
    },
  });
  assert.deepEqual(request.translations, [
    { file: text.sourceFile, key: text.key, source: text.source },
  ]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.batches, 1);
  assert.deepEqual(
    result.translations.map((item) => item.value),
    ["<your API key>", "{count}", "<b>Hola {name}</b>"]
  );
});

test("uses the Eve structured session API and preserves placeholders", async () => {
  const missing = [
    {
      locale: "fr",
      sourceFile: "en.json",
      targetFile: "fr.json",
      key: "Home.title",
      source: "Hello {name}",
      context: {
        namespace: "Home",
        nearby: [
          {
            key: "Home.subtitle",
            source: "Welcome",
            translation: "Bienvenue",
          },
        ],
      },
    },
  ];

  const result = await translateMissingEntries({
    missing,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    guidance,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/eve/v1/session")) {
        assert.equal(
          options.headers.Authorization,
          `Basic ${Buffer.from("test-user:test-password").toString("base64")}`
        );
        const request = JSON.parse(options.body);
        assert.equal(request.outputSchema.properties.translations.minItems, 1);
        const message = JSON.parse(request.message);
        assert.deepEqual(message.guidance.context, {
          general: guidance.default.context,
          locale: guidance.locales.fr.context,
        });
        assert.deepEqual(message.guidance.instructions, {
          general: guidance.default.instructions,
          locale: guidance.locales.fr.instructions,
          terminology: guidance.locales.fr.terminology,
        });
        assert.equal("context" in message, false);
        assert.equal("instructions" in message, false);
        assert.equal("forbiddenTerms" in message.guidance.instructions, false);
        assert.equal(message.translations[0].context.nearby[0].translation, "Bienvenue");
        return {
          ok: true,
          status: 200,
          json: async () => ({ sessionId: "session-1" }),
        };
      }

      return {
        ok: true,
        status: 200,
        text: async () =>
          `${JSON.stringify({
            type: "result.completed",
            data: {
              result: {
                translations: [
                  { file: "en.json", key: "Home.title", translation: "Bonjour {name}" },
                ],
              },
            },
          })}\n`,
      };
    },
  });

  assert.equal(result.batches, 1);
  assert.equal(result.translations[0].value, "Bonjour {name}");
});

test("translates more than 500 keys in bounded batches", async () => {
  const missing = Array.from({ length: 501 }, (_, index) => ({
    locale: "fr",
    sourceFile: "en.json",
    targetFile: "fr.json",
    key: `Bulk.key${index}`,
    source: `Value ${index}`,
  }));
  const pendingBatches = [];

  const result = await translateMissingEntries({
    missing,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    batchSize: 50,
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/eve/v1/session")) {
        const batch = JSON.parse(JSON.parse(options.body).message).translations;
        pendingBatches.push(batch);
        return {
          ok: true,
          status: 200,
          json: async () => ({ sessionId: `session-${pendingBatches.length}` }),
        };
      }

      const batch = pendingBatches.shift();
      return {
        ok: true,
        status: 200,
        text: async () =>
          `${JSON.stringify({
            type: "result.completed",
            data: {
              result: {
                translations: batch.map(({ file, key, source }) => ({
                  file,
                  key,
                  translation: source,
                })),
              },
            },
          })}\n`,
      };
    },
  });

  assert.equal(result.batches, 11);
  assert.equal(result.translations.length, 501);
});

test("returns when Eve completes a result without closing the stream", {
  timeout: 1_000,
}, async () => {
  const missing = [
    {
      locale: "fr",
      sourceFile: "en.json",
      targetFile: "fr.json",
      key: "Home.title",
      source: "Hello {name}",
    },
  ];
  let streamCancelled = false;
  const body = new ReadableStream({
    start(controller) {
      const event = new TextEncoder().encode(
        `${JSON.stringify({
          type: "result.completed",
          data: {
            result: {
              translations: [{ file: "en.json", key: "Home.title", translation: "Bonjour {name}" }],
            },
          },
        })}\n`
      );
      const midpoint = Math.floor(event.length / 2);
      controller.enqueue(event.slice(0, midpoint));
      controller.enqueue(event.slice(midpoint));
    },
    cancel() {
      streamCancelled = true;
    },
  });

  const result = await translateMissingEntries({
    missing,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 0,
    fetchImpl: async (url) =>
      url.endsWith("/eve/v1/session")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ sessionId: "session-1" }),
          }
        : {
            ok: true,
            status: 200,
            body,
            text: () => new Promise(() => {}),
          },
  });

  assert.equal(result.translations[0].value, "Bonjour {name}");
  assert.equal(streamCancelled, true);
});

test("cancels the stream when Eve reports a failure", { timeout: 1_000 }, async () => {
  const missing = [
    {
      locale: "fr",
      sourceFile: "en.json",
      targetFile: "fr.json",
      key: "Home.title",
      source: "Hello {name}",
    },
  ];
  let streamCancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `${JSON.stringify({
            type: "turn.failed",
            data: { message: "model unavailable" },
          })}\n`
        )
      );
    },
    cancel() {
      streamCancelled = true;
    },
  });

  const result = await translateMissingEntries({
    missing,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 0,
    fetchImpl: async (url) =>
      url.endsWith("/eve/v1/session")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ sessionId: "session-1" }),
          }
        : {
            ok: true,
            status: 200,
            body,
          },
  });

  assert.deepEqual(result.translations, []);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].locale, "fr");
  assert.equal(result.failures[0].keys, 1);
  assert.match(result.failures[0].reason, /Translation agent failed: model unavailable/);
  assert.equal(streamCancelled, true);
});

test("defers a batch whose Eve result changes placeholders", async () => {
  const result = await translateMissingEntries({
    missing: [
      {
        locale: "fr",
        sourceFile: "en.json",
        targetFile: "fr.json",
        key: "Home.title",
        source: "Hello {name}",
      },
    ],
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    fetchImpl: async (url) =>
      url.endsWith("/eve/v1/session")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ sessionId: "session-1" }),
          }
        : {
            ok: true,
            status: 200,
            text: async () =>
              `${JSON.stringify({
                type: "result.completed",
                data: {
                  result: {
                    translations: [{ file: "en.json", key: "Home.title", translation: "Bonjour" }],
                  },
                },
              })}\n`,
          },
  });

  assert.deepEqual(result.translations, []);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].reason, /changed placeholders/);
});

test("defers a batch whose Eve result uses forbidden terminology", async () => {
  const result = await translateMissingEntries({
    missing: [
      {
        locale: "fr",
        sourceFile: "en.json",
        targetFile: "fr.json",
        key: "Home.token",
        source: "Token",
      },
    ],
    guidance,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 0,
    fetchImpl: async (url) =>
      url.endsWith("/eve/v1/session")
        ? {
            ok: true,
            status: 200,
            json: async () => ({ sessionId: "session-1" }),
          }
        : {
            ok: true,
            status: 200,
            text: async () =>
              `${JSON.stringify({
                type: "result.completed",
                data: {
                  result: {
                    translations: [{ file: "en.json", key: "Home.token", translation: "Jeton" }],
                  },
                },
              })}\n`,
          },
  });

  assert.deepEqual(result.translations, []);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].reason, /use Token \/ Tokens/);
});

test("feeds validation failures back to Eve before retrying a batch", async () => {
  const sessionMessages = [];
  let streams = 0;
  const result = await translateMissingEntries({
    missing: [
      {
        locale: "fr",
        sourceFile: "en.json",
        targetFile: "fr.json",
        key: "Home.token",
        source: "Token",
      },
    ],
    guidance,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 1,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/eve/v1/session")) {
        sessionMessages.push(JSON.parse(JSON.parse(options.body).message));
        return {
          ok: true,
          status: 200,
          json: async () => ({ sessionId: `session-${sessionMessages.length}` }),
        };
      }

      streams += 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          `${JSON.stringify({
            type: "result.completed",
            data: {
              result: {
                translations: [
                  {
                    file: "en.json",
                    key: "Home.token",
                    translation: streams === 1 ? "Jeton" : "Token",
                  },
                ],
              },
            },
          })}\n`,
      };
    },
  });

  assert.equal(result.translations[0].value, "Token");
  assert.equal("retryFeedback" in sessionMessages[0], false);
  assert.match(sessionMessages[1].retryFeedback.reason, /jeton \/ jetons/);
  assert.match(sessionMessages[1].retryFeedback.instruction, /Regenerate the full batch/);
});

test("validates approved locale terminology independently", () => {
  assert.doesNotThrow(() =>
    validateTerminology({
      locale: "fr",
      entries: [{ key: "Home.token", value: "Créer un Token" }],
      guidance,
    })
  );
  assert.throws(
    () =>
      validateTerminology({
        locale: "fr",
        entries: [{ key: "Home.token", value: "Créer un jeton" }],
        guidance,
      }),
    /jeton \/ jetons/
  );
});

test("preserves ICU selectors and markup while allowing translated branch text", () => {
  const source = "<Link>{count, plural, one {# item} other {# items}}</Link>";
  const translation = "<Link>{count, plural, one {# article} other {# articles}}</Link>";
  const changedSelector = "<Link>{count, plural, one {# article}}</Link>";

  assert.deepEqual(extractPlaceholderTokens(source), extractPlaceholderTokens(translation));
  assert.notDeepEqual(extractPlaceholderTokens(source), extractPlaceholderTokens(changedSelector));
});

test("creates translation commits through GitHub without overriding the app identity", async () => {
  let request;
  const encodedContents = Buffer.from('{"test":true}').toString("base64");
  const commit = await createCommitOnBranch({
    repository: "solana-foundation/solana-developer-platform",
    branch: "sdp/release-main",
    expectedHeadOid: "abc123",
    headline: "chore(i18n): translate missing release strings",
    additions: [{ path: "apps/sdp-web/messages/fr.json", contents: encodedContents }],
    token: "test-token",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: { oid: "def456", url: "https://github.test/commit/def456" },
              },
            },
          }),
      };
    },
  });

  assert.equal(commit.oid, "def456");
  assert.equal(request.url, "https://api.github.com/graphql");
  assert.equal(request.options.headers.Authorization, "Bearer test-token");
  const input = JSON.parse(request.options.body).variables.input;
  assert.deepEqual(input, {
    branch: {
      repositoryNameWithOwner: "solana-foundation/solana-developer-platform",
      branchName: "sdp/release-main",
    },
    expectedHeadOid: "abc123",
    message: { headline: "chore(i18n): translate missing release strings" },
    fileChanges: {
      additions: [{ path: "apps/sdp-web/messages/fr.json", contents: encodedContents }],
    },
  });
  assert.equal("author" in input, false);
  assert.equal("committer" in input, false);
});

test("surfaces GraphQL commit errors returned with HTTP 200", async () => {
  await assert.rejects(
    createCommitOnBranch({
      repository: "solana-foundation/solana-developer-platform",
      branch: "sdp/release-main",
      expectedHeadOid: "stale-head",
      headline: "chore(i18n): translate missing release strings",
      additions: [],
      token: "test-token",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ errors: [{ message: "Expected head oid mismatch" }] }),
      }),
    }),
    /Expected head oid mismatch/
  );
});

test("translation workflow mints a fresh write token only after generation", () => {
  const workflow = fs.readFileSync(
    path.resolve(import.meta.dirname, "../.github/workflows/release-please.yml"),
    "utf8"
  );

  const job = workflow.split("  translate-release-strings:")[1].split("  publish-release:")[0];
  const [generation, publication] = job.split("      - name: Create release app token");
  assert.match(generation, /persist-credentials: false/);
  assert.match(generation, /translate-missing\.mjs --generate/);
  assert.doesNotMatch(generation, /GITHUB_TOKEN|git checkout|git push|RELEASE_APP_PRIVATE_KEY/);
  assert.match(publication, /translate-missing\.mjs --publish/);
  assert.doesNotMatch(publication, /TRANSLATION_AGENT_PASSWORD/);
});

test("queues a committed translation whose source placeholders changed", () => {
  const messagesDir = createFixture();
  // Reproduces the 2026-08-04 wedge: en gained a placeholder, fr kept the old
  // value. The key is present, so the collector used to skip it while the
  // validator kept rejecting it, and no run could ever produce a clean tree.
  writeJson(path.join(messagesDir, "en.json"), { Home: { title: "Hello {first} {last}" } });

  const { missing } = collectMissingTranslations({ messagesDir, sourceLocale: "en" });
  const entry = missing.find((item) => item.locale === "fr" && item.key === "Home.title");

  assert.ok(entry, "stale fr key must be queued for retranslation");
  assert.equal(entry.stale, true);
  assert.deepEqual(entry.defects, ["placeholder mismatch"]);
  assert.equal(entry.source, "Hello {first} {last}");
});

test("repairs a stale translation instead of refusing to overwrite it", () => {
  const messagesDir = createFixture();
  writeJson(path.join(messagesDir, "en.json"), { Home: { title: "Hello {first} {last}" } });

  const { missing } = collectMissingTranslations({ messagesDir, sourceLocale: "en" });
  applyTranslations({
    messagesDir,
    translations: missing.map((entry) => ({ ...entry, value: entry.source })),
  });

  const fr = JSON.parse(fs.readFileSync(path.join(messagesDir, "fr.json"), "utf8"));
  assert.equal(fr.Home.title, "Hello {first} {last}");
  assert.doesNotThrow(() => validateCatalogs({ messagesDir, sourceLocale: "en" }));
});

test("queues a committed translation that violates locale terminology", () => {
  const messagesDir = createFixture();
  writeJson(path.join(messagesDir, "en.json"), { Home: { title: "Hello {name}", token: "Token" } });
  writeJson(path.join(messagesDir, "fr.json"), {
    Home: { title: "Bonjour {name}", token: "Jeton" },
  });

  const { missing } = collectMissingTranslations({ messagesDir, sourceLocale: "en", guidance });
  const entry = missing.find((item) => item.locale === "fr" && item.key === "Home.token");

  assert.ok(entry, "terminology violation must be queued for retranslation");
  assert.equal(entry.stale, true);
  assert.deepEqual(entry.defects, ["terminology"]);
});

test("still refuses to overwrite a healthy existing translation", () => {
  const messagesDir = createFixture();
  assert.throws(
    () =>
      applyTranslations({
        messagesDir,
        translations: [{ targetFile: "fr.json", key: "Home.title", value: "Salut {name}" }],
      }),
    /Refusing to overwrite existing translation Home\.title/
  );
});

test("allowMissing reports drift while ignoring untranslated keys", () => {
  const messagesDir = createFixture();
  // fr/dashboard.json is missing Dashboard.save, which allowMissing tolerates.
  assert.doesNotThrow(() =>
    validateCatalogs({ messagesDir, sourceLocale: "en", allowMissing: true })
  );
  assert.throws(
    () => validateCatalogs({ messagesDir, sourceLocale: "en" }),
    /missing Dashboard\.save/
  );

  writeJson(path.join(messagesDir, "en.json"), { Home: { title: "Hello {first} {last}" } });
  assert.throws(
    () => validateCatalogs({ messagesDir, sourceLocale: "en", allowMissing: true }),
    /placeholder mismatch for Home\.title/
  );
});

test("the validator rejects nothing the collector fails to queue", () => {
  const messagesDir = createFixture();
  // Induce every defect class at once.
  writeJson(path.join(messagesDir, "en.json"), {
    Home: { title: "Hello {first} {last}", token: "Token" },
  });
  writeJson(path.join(messagesDir, "fr.json"), {
    Home: { title: "Bonjour {name}", token: "Jeton" },
  });

  const { missing } = collectMissingTranslations({ messagesDir, sourceLocale: "en", guidance });
  const queued = new Set(
    missing.map((entry) => `${entry.locale}/${entry.targetFile}:${entry.key}`)
  );

  let errors = [];
  try {
    validateCatalogs({ messagesDir, sourceLocale: "en", guidance });
  } catch (error) {
    errors = error.message.split("\n").slice(1);
  }
  assert.ok(errors.length > 0, "fixture must produce validation errors");

  // Every error line ends in the key it concerns; all of them must be queued.
  for (const error of errors) {
    const [location, detail] = error.split(": ");
    const key = detail.split(" ").at(-1);
    const targetFile = location.split("/").slice(1).join("/");
    const locale = location.split("/")[0];
    assert.ok(
      queued.has(`${locale}/${targetFile}:${key}`),
      `validator rejected ${locale}/${targetFile}:${key} but the collector never queued it`
    );
  }

  // And filling the queue clears the validator completely.
  applyTranslations({
    messagesDir,
    translations: missing.map((entry) => ({ ...entry, value: entry.source })),
  });
  assert.doesNotThrow(() => validateCatalogs({ messagesDir, sourceLocale: "en", guidance }));
});

test("keeps translations from batches that succeeded when another batch fails", async () => {
  const missing = [
    { locale: "fr", sourceFile: "en.json", targetFile: "fr.json", key: "Home.a", source: "A" },
    { locale: "es", sourceFile: "en.json", targetFile: "es.json", key: "Home.a", source: "A" },
  ];

  const result = await translateMissingEntries({
    missing,
    agentUrl: "https://translation.example.test",
    agentUsername: "test-user",
    agentPassword: "test-password",
    maxRetries: 0,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/eve/v1/session")) {
        const locale = JSON.parse(JSON.parse(init.body).message).targetLocale;
        if (locale === "es") {
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200, json: async () => ({ sessionId: "session-1" }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          `${JSON.stringify({
            type: "result.completed",
            data: {
              result: { translations: [{ file: "en.json", key: "Home.a", translation: "A" }] },
            },
          })}\n`,
      };
    },
  });

  assert.equal(result.batches, 2);
  assert.equal(result.translations.length, 1, "the fr batch must survive the es failure");
  assert.equal(result.translations[0].locale, "fr");
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].locale, "es");
  assert.match(result.failures[0].reason, /HTTP 503/);
});

test("reports a run that threw before it could summarize", () => {
  process.env.GITHUB_RUN_ID = "424242";

  const markdown = failureMarkdown("Cannot add wallet.balance.label: balance is not an object");

  assert.match(markdown, /<!-- sdp-translation-summary -->/, "must update the summary in place");
  assert.match(markdown, /Status: \*\*failed\*\*/);
  assert.match(markdown, /Cannot add wallet\.balance\.label: balance is not an object/);
  assert.ok(
    markdown.includes(
      "- Failing run: https://github.com/solana-foundation/solana-developer-platform/actions/runs/424242"
    ),
    "the comment has to link the run that failed, because the run itself is green"
  );
  assert.match(markdown, /does not gate the push to `main`/);
});

test("omits the run link outside a workflow run", () => {
  delete process.env.GITHUB_RUN_ID;

  const markdown = failureMarkdown("boom");

  assert.doesNotMatch(markdown, /Failing run/);
  assert.match(markdown, /Status: \*\*failed\*\*/);
});

test("a summary that already posted is not replaced by a bare failure", () => {
  process.env.GITHUB_RUN_ID = "424242";

  assert.equal(
    failureReport("2 batch(es) failed", { summaryReported: true }),
    null,
    "the partial summary already says more than a failure comment would"
  );
  assert.match(
    failureReport("2 batch(es) failed", { summaryReported: false }),
    /Status: \*\*failed\*\*/
  );
});

test("summary status names the outcome the runbook documents", () => {
  assert.match(summaryMarkdown({ missing: [], noOp: true }), /Status: \*\*no-op\*\*/);
  assert.match(summaryMarkdown({ missing: [{ locale: "fr" }] }), /Status: \*\*generated\*\*/);
  assert.match(
    summaryMarkdown({
      missing: [{ locale: "fr" }],
      failures: [{ locale: "fr", keys: 3, reason: "HTTP 503" }],
    }),
    /Status: \*\*partial\*\*/
  );
});
