import assert from "node:assert/strict";
import { z } from "zod";
import type { SecretLocation } from "@/credentials/ref";
import { createSecretManagerStore } from "@/credentials/secret-manager";
import { STORE_LOCATION } from "./credential-store";

// An in-memory Secret Manager behind its REST API and the metadata server, answering as Google
// does: resource names spell the project by number, an empty list is `{}`, and a version that is
// not enabled cannot be accessed or changed out of `DESTROYED`.

const METADATA = "http://metadata.google.internal/computeMetadata/v1";
const ACCESS_TOKEN = "ya29.test-access-token";
const PROJECT_NUMBER = "481516234";
const PATH =
  /^\/v1\/projects\/([^/]+)\/secrets(?:\/([^/:]+))?(?:\/versions(?:\/([0-9]+))?)?(?::([A-Za-z]+))?$/;

const LIST_FILTER = /^state:\(([A-Z]+(?: OR [A-Z]+)*)\)$/;

const ACTION_STATE = { enable: "ENABLED", disable: "DISABLED", destroy: "DESTROYED" } as const;
type GcpState = (typeof ACTION_STATE)[keyof typeof ACTION_STATE];

const addVersionBody = z.strictObject({ payload: z.strictObject({ data: z.base64() }) });

const failure = (status: number, code: string) =>
  Response.json({ error: { status: code } }, { status });

export function fakeSecretManager(location: SecretLocation) {
  const secrets = new Map<string, { state: GcpState; data: string }[]>();
  let reachable = true;
  // A concurrent caller's state change that lands just before the next one.
  let racingState: GcpState | null = null;
  let listingLags = false;
  let accessAnswersVersion: number | null = null;

  function answer(url: URL, init: RequestInit): Response {
    if (url.href === `${METADATA}/instance/service-accounts/default/token`) {
      return Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 });
    }
    if (url.href === `${METADATA}/project/project-id`) return new Response(location.projectId);
    if (url.href === `${METADATA}/project/numeric-project-id`) return new Response(PROJECT_NUMBER);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${ACCESS_TOKEN}`);
    const match = PATH.exec(url.pathname);
    assert.ok(match, `not a Secret Manager path: ${url.pathname}`);
    const [, project, secret, versionNumber, action] = match;
    assert.ok([location.projectId, PROJECT_NUMBER].includes(project), `project ${project}`);
    const name = (version: number) =>
      `projects/${PROJECT_NUMBER}/secrets/${secret}/versions/${version}`;

    if (secret === undefined) {
      const id = url.searchParams.get("secretId");
      assert.ok(init.method === "POST" && id !== null, "a secret is created by POST with its id");
      if (secrets.has(id)) return failure(409, "ALREADY_EXISTS");
      secrets.set(id, []);
      return Response.json({ name: `projects/${PROJECT_NUMBER}/secrets/${id}` });
    }
    const versions = secrets.get(secret);
    if (versions === undefined) return failure(404, "NOT_FOUND");
    if (action === "addVersion") {
      const { payload } = addVersionBody.parse(JSON.parse(String(init.body)));
      versions.push({ state: "ENABLED", data: payload.data });
      return Response.json({ name: name(versions.length) });
    }
    if (versionNumber === undefined) {
      assert.ok(versions.length <= Number(url.searchParams.get("pageSize")), "one page");
      const filter = url.searchParams.get("filter");
      const states = filter === null ? null : LIST_FILTER.exec(filter)?.[1]?.split(" OR ");
      assert.ok(states !== undefined, `not a version state filter: ${filter}`);
      // Newest first, as Google lists them.
      const listed = listingLags
        ? []
        : versions
            .map(({ state }, index) => ({ name: name(index + 1), state }))
            .filter(({ state }) => states === null || states.includes(state));
      return Response.json(listed.length === 0 ? {} : { versions: listed.reverse() });
    }

    const number = Number(versionNumber);
    const version = versions[number - 1];
    if (version === undefined) return failure(404, "NOT_FOUND");
    switch (action) {
      case undefined:
        return Response.json({ name: name(number), state: version.state });
      case "access":
        if (version.state !== "ENABLED") return failure(400, "FAILED_PRECONDITION");
        return Response.json({
          name: name(accessAnswersVersion === null ? number : accessAnswersVersion),
          payload: { data: version.data },
        });
      case "enable":
      case "disable":
      case "destroy": {
        const current = racingState === null ? version : { ...version, state: racingState };
        racingState = null;
        versions[number - 1] = current;
        if (current.state === "DESTROYED") return failure(400, "FAILED_PRECONDITION");
        versions[number - 1] = {
          state: ACTION_STATE[action],
          data: action === "destroy" ? "" : current.data,
        };
        return Response.json({ name: name(number), state: ACTION_STATE[action] });
      }
      default:
        assert.fail(`not a Secret Manager action: ${action}`);
    }
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (!reachable) throw new TypeError("fetch failed");
    assert.ok(init, "every Secret Manager call carries its options");
    return answer(new URL(String(input)), init);
  };

  return {
    fetch,
    projectNumber: PROJECT_NUMBER,
    leaveWithoutVersion(credentialId: string) {
      secrets.set(`${location.secretPrefix}-${credentialId}`, []);
    },
    raceNextStateChange(state: GcpState) {
      racingState = state;
    },
    goDown() {
      reachable = false;
    },
    lagListing() {
      listingLags = true;
    },
    answerAccessAs(version: number) {
      accessAnswersVersion = version;
    },
  };
}

export function secretManagerStore() {
  const google = fakeSecretManager(STORE_LOCATION);
  const store = createSecretManagerStore({
    location: STORE_LOCATION,
    projectNumber: google.projectNumber,
    fetch: google.fetch,
    now: Date.now,
  });
  return { google, store };
}
