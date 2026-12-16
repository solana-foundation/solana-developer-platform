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
type StateAction = keyof typeof ACTION_STATE;
type GcpState = (typeof ACTION_STATE)[StateAction];

interface HeldVersion {
  state: GcpState;
  data: string;
  scheduledDestroyTime?: string;
}

const createSecretBody = z.object({ versionDestroyTtl: z.string().optional() });
const addVersionBody = z.strictObject({ payload: z.strictObject({ data: z.base64() }) });

const failure = (status: number, code: string) =>
  Response.json({ error: { status: code } }, { status });

function changed(action: StateAction, current: HeldVersion, ttl: string | null): HeldVersion {
  if (action !== "destroy") return { state: ACTION_STATE[action], data: current.data };
  if (ttl === null) return { state: "DESTROYED", data: "" };
  const scheduledDestroyTime = new Date(Date.now() + Number.parseInt(ttl, 10) * 1000).toISOString();
  return { state: "DISABLED", data: current.data, scheduledDestroyTime };
}

export function fakeSecretManager(location: SecretLocation) {
  const secrets = new Map<string, { versionDestroyTtl: string | null; versions: HeldVersion[] }>();
  const stateChanges: { version: number; action: StateAction }[] = [];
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
    const wire = (version: number, { state, scheduledDestroyTime }: HeldVersion) => ({
      name: name(version),
      state,
      scheduledDestroyTime,
    });

    if (secret === undefined) {
      const id = url.searchParams.get("secretId");
      assert.ok(init.method === "POST" && id !== null, "a secret is created by POST with its id");
      const { versionDestroyTtl } = createSecretBody.parse(JSON.parse(String(init.body)));
      if (secrets.has(id)) return failure(409, "ALREADY_EXISTS");
      secrets.set(id, { versionDestroyTtl: versionDestroyTtl ?? null, versions: [] });
      return Response.json({ name: `projects/${PROJECT_NUMBER}/secrets/${id}` });
    }
    const held = secrets.get(secret);
    if (held === undefined) return failure(404, "NOT_FOUND");
    const { versions } = held;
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
            .map((version, index) => wire(index + 1, version))
            .filter(({ state }) => states === null || states.includes(state));
      return Response.json(listed.length === 0 ? {} : { versions: listed.reverse() });
    }

    const number = Number(versionNumber);
    const version = versions[number - 1];
    if (version === undefined) return failure(404, "NOT_FOUND");
    switch (action) {
      case undefined:
        return Response.json(wire(number, version));
      case "access":
        if (version.state !== "ENABLED") return failure(400, "FAILED_PRECONDITION");
        return Response.json({
          name: name(accessAnswersVersion === null ? number : accessAnswersVersion),
          payload: { data: version.data },
        });
      case "enable":
      case "disable":
      case "destroy": {
        stateChanges.push({ version: number, action });
        const current = racingState === null ? version : { state: racingState, data: version.data };
        racingState = null;
        versions[number - 1] = current;
        if (current.state === "DESTROYED") return failure(400, "FAILED_PRECONDITION");
        const next = changed(action, current, held.versionDestroyTtl);
        versions[number - 1] = next;
        return Response.json(wire(number, next));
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
    stateChanges,
    versionDestroyTtl(credentialId: string) {
      const held = secrets.get(`${location.secretPrefix}-${credentialId}`);
      assert.ok(held, `no secret for ${credentialId}`);
      return held.versionDestroyTtl;
    },
    holdSecret(secretId: string, versions: readonly { state: GcpState; payload: string }[]) {
      secrets.set(secretId, {
        versionDestroyTtl: null,
        versions: versions.map(({ state, payload }) => ({
          state,
          data: Buffer.from(payload, "utf8").toString("base64"),
        })),
      });
    },
    leaveWithoutVersion(credentialId: string) {
      secrets.set(`${location.secretPrefix}-${credentialId}`, {
        versionDestroyTtl: null,
        versions: [],
      });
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
