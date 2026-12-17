import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import {
  CREDENTIAL_SECRET_VERSION_STATES,
  isCredentialSecretVersionLive,
} from "@sdp/types/custody";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { JsonValue } from "@/lib/idempotency";
import { getLogger } from "@/runtime/logger";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { env as baseEnv } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import {
  addCredentialVersion,
  createCredential,
  destroyCredentialVersion,
  generateFireblocksKey,
  joinFireblocksApiKey,
  listCredentialVersions,
} from "./safe-proxy-credentials";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test" };
const CREDENTIAL_ID = "pcred_6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10";
const OTHER_CREDENTIAL_ID = "pcred_0b8e4d2c-7a15-4f3e-8d21-5c9a6b3e1f47";
const SECRET_REF = `projects/sdp-test/secrets/sdp-provider-credentials-${CREDENTIAL_ID}`;
const NUMBERED_SECRET = `projects/481516234/secrets/sdp-provider-credentials-${CREDENTIAL_ID}`;
const OTHER_SECRET = `projects/481516234/secrets/sdp-provider-credentials-${OTHER_CREDENTIAL_ID}`;
const PRIVY_WRITE = {
  provider: "privy",
  payload: { appId: "app-7f2", appSecret: "secret-7f2" },
} as const;
const ORIGIN = "http://127.0.0.1:47901/credentials";

afterEach(() => vi.restoreAllMocks());

function answering(status: number, body: JsonValue) {
  return stubProviderFetch().mockResolvedValueOnce(Response.json(body, { status }));
}

async function sent(fetch: ReturnType<typeof stubProviderFetch>) {
  const request = new Request(...required(fetch.mock.calls[0]));
  const body = await request.text();
  return {
    call: `${request.method} ${request.url}`,
    body: body === "" ? null : z.json().parse(JSON.parse(body)),
    caller: request.headers.get("x-safe-proxy-local-caller"),
  };
}

async function expectSent<T>(
  run: () => Promise<T>,
  answer: { status: number; body: JsonValue },
  request: { call: string; body: JsonValue },
  result: T
): Promise<void> {
  const fetch = answering(answer.status, answer.body);
  await expect(run()).resolves.toEqual(result);
  expect(await sent(fetch)).toEqual({ ...request, caller: "cron" });
  vi.restoreAllMocks();
}

async function refusalCode(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    if (error instanceof CredentialSecretStoreError) return error.code;
    throw error;
  }
  throw new Error("the operation was not refused");
}

describe("Safe Proxy credential client", () => {
  it("attributes background version listings and destruction to the credential owner", async () => {
    const cleanup = { organizationId: "org_cleanup", signal: new AbortController().signal };
    const ref = `${SECRET_REF}/versions/1`;
    const fetch = answering(200, { versions: [{ ref, state: "disabled" }] });
    fetch.mockResolvedValueOnce(Response.json({ ref, state: "destroyed" }));
    await listCredentialVersions(env, SECRET_REF, cleanup);
    await destroyCredentialVersion(env, ref, cleanup);
    expect(
      fetch.mock.calls.map((args) => new Request(...args).headers.get("sdp-organization-id"))
    ).toEqual(["org_cleanup", "org_cleanup"]);
  });

  it("sends each operation to its credential path under the process's caller, and accepts refs spelled with the project number", async () => {
    await expectSent(
      () => createCredential(env, SECRET_REF, PRIVY_WRITE),
      { status: 201, body: { ref: `${NUMBERED_SECRET}/versions/1` } },
      { call: `POST ${ORIGIN}/${CREDENTIAL_ID}`, body: PRIVY_WRITE },
      `${NUMBERED_SECRET}/versions/1`
    );
    await expectSent(
      () => addCredentialVersion(env, SECRET_REF, PRIVY_WRITE),
      { status: 201, body: { ref: `${NUMBERED_SECRET}/versions/2` } },
      { call: `POST ${ORIGIN}/${CREDENTIAL_ID}/versions`, body: PRIVY_WRITE },
      `${NUMBERED_SECRET}/versions/2`
    );
    await expectSent(
      () => generateFireblocksKey(env, SECRET_REF),
      { status: 201, body: { ref: `${NUMBERED_SECRET}/versions/1`, csrPem: "csr-pem-4c1" } },
      { call: `POST ${ORIGIN}/${CREDENTIAL_ID}/generate`, body: { provider: "fireblocks" } },
      { ref: `${NUMBERED_SECRET}/versions/1`, csrPem: "csr-pem-4c1" }
    );
    await expectSent(
      () => joinFireblocksApiKey(env, SECRET_REF, `${NUMBERED_SECRET}/versions/1`, "api-user-9d3"),
      { status: 201, body: { ref: `${NUMBERED_SECRET}/versions/2` } },
      {
        call: `POST ${ORIGIN}/${CREDENTIAL_ID}/versions`,
        body: {
          provider: "fireblocks",
          secretRef: `${NUMBERED_SECRET}/versions/1`,
          payload: { apiKey: "api-user-9d3" },
        },
      },
      `${NUMBERED_SECRET}/versions/2`
    );
    await expectSent(
      () => listCredentialVersions(env, SECRET_REF),
      {
        status: 200,
        body: { versions: [{ ref: `${NUMBERED_SECRET}/versions/2`, state: "disabled" }] },
      },
      { call: `GET ${ORIGIN}/${CREDENTIAL_ID}/versions?live=true`, body: null },
      [{ ref: `${NUMBERED_SECRET}/versions/2`, state: "disabled" }]
    );
    await expectSent(
      () => destroyCredentialVersion(env, `${SECRET_REF}/versions/2`),
      { status: 200, body: { ref: `${NUMBERED_SECRET}/versions/2`, state: "destroyed" } },
      { call: `POST ${ORIGIN}/${CREDENTIAL_ID}/versions/2/destroy`, body: null },
      undefined
    );
  });

  it.each([
    [404, "sdp_safe_proxy_credential_not_found", "MISSING_SECRET"],
    [409, "sdp_safe_proxy_credential_version_destroyed", "MISSING_SECRET"],
    [404, "sdp_safe_proxy_not_found", "UPSTREAM_ERROR"],
    [409, "sdp_safe_proxy_credential_exists", "SECRET_EXISTS"],
    [409, "conflict", "UPSTREAM_ERROR"],
    [503, "sdp_safe_proxy_credential_store_unavailable", "UPSTREAM_ERROR"],
    [400, "sdp_safe_proxy_credential_payload_invalid", "INVALID_CONFIGURATION"],
    [401, "sdp_safe_proxy_unauthorized", "INVALID_CONFIGURATION"],
    [403, "sdp_safe_proxy_caller_not_allowed", "INVALID_CONFIGURATION"],
    [413, "sdp_safe_proxy_payload_too_large", "INVALID_CONFIGURATION"],
    [403, "forbidden", "UPSTREAM_ERROR"],
  ] as const)("reads a %i %s refusal as %s", async (status, error, code) => {
    answering(status, { error });

    expect(await refusalCode(addCredentialVersion(env, SECRET_REF, PRIVY_WRITE))).toBe(code);
  });

  it("reads a request that got no answer as an upstream failure", async () => {
    stubProviderFetch().mockRejectedValueOnce(new TypeError("fetch failed"));

    expect(await refusalCode(createCredential(env, SECRET_REF, PRIVY_WRITE))).toBe(
      "UPSTREAM_ERROR"
    );
  });

  it("lists a credential Safe Proxy does not hold as having no versions", async () => {
    answering(404, { error: "sdp_safe_proxy_credential_not_found" });

    await expect(listCredentialVersions(env, SECRET_REF)).resolves.toEqual([]);
  });

  it("refuses a ref outside this deployment's credentials before sending anything", async () => {
    const fetch = stubProviderFetch();

    expect(
      await refusalCode(
        createCredential(
          env,
          `projects/sdp-test/secrets/other-prefix-${CREDENTIAL_ID}`,
          PRIVY_WRITE
        )
      )
    ).toBe("INVALID_SECRET_REF");
    expect(
      await refusalCode(
        joinFireblocksApiKey(env, SECRET_REF, `${OTHER_SECRET}/versions/1`, "api-user-9d3")
      )
    ).toBe("INVALID_SECRET_REF");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a write answered with another credential's version as an unknown outcome, logging the risk without the secret's name", async () => {
    answering(201, { ref: `${OTHER_SECRET}/versions/1` });
    const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => undefined);

    expect(await refusalCode(createCredential(env, SECRET_REF, PRIVY_WRITE))).toBe(
      "UPSTREAM_ERROR"
    );
    expect(logged.mock.calls).toEqual([
      [
        {
          providerCredentialId: CREDENTIAL_ID,
          reason: "secret_write_answer_unrecognized",
        },
        "provider_credential_orphan_risk",
      ],
    ]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(OTHER_CREDENTIAL_ID);
  });

  it("refuses a listing that names another credential's version", async () => {
    answering(200, { versions: [{ ref: `${OTHER_SECRET}/versions/1`, state: "enabled" }] });

    expect(await refusalCode(listCredentialVersions(env, SECRET_REF))).toBe("UPSTREAM_ERROR");
  });

  it.each([
    ["another version", { ref: `${NUMBERED_SECRET}/versions/3`, state: "destroyed" }],
    ["another credential's version", { ref: `${OTHER_SECRET}/versions/2`, state: "destroyed" }],
  ])("refuses a destroy confirmed for %s", async (_case, answer) => {
    answering(200, answer);

    expect(await refusalCode(destroyCredentialVersion(env, `${SECRET_REF}/versions/2`))).toBe(
      "UPSTREAM_ERROR"
    );
  });

  it.each(CREDENTIAL_SECRET_VERSION_STATES)(
    "takes a destroy answered with the version %s as confirmed only once the version is retired",
    async (state) => {
      answering(200, { ref: `${NUMBERED_SECRET}/versions/2`, state });
      const destroy = destroyCredentialVersion(env, `${SECRET_REF}/versions/2`);

      if (!isCredentialSecretVersionLive(state)) {
        await expect(destroy).resolves.toBeUndefined();
      } else {
        expect(await refusalCode(destroy)).toBe("UPSTREAM_ERROR");
      }
    }
  );
});
