import { SDP_TERMS } from "@sdp/types/mainnet-access";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { MainnetAccessRepository } from "@/db/repositories/mainnet-access.repository";
import { app } from "@/index";
import { runBackofficeCommand } from "@/services/backoffice-ops";
import { correctMainnetAccess } from "@/services/mainnet-access.service";
import { requesterEmailDomain } from "@/services/mainnet-access-email";
import { syncProviderAccessFromClerk } from "@/services/provider-availability.service";
import { ALL_API_KEY_GRANTS, TEST_API_KEY, TEST_SEEDED_API_KEY } from "@/test/fixtures/api-keys";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { env } from "@/test/helpers/env";
import { recordLoggedEvents } from "@/test/helpers/log-events";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const ORGANIZATION_ID = TEST_SEEDED_API_KEY.organizationId;
const PATH = `/v1/organizations/${ORGANIZATION_ID}/mainnet-access`;
const MEMBER_USER = { id: "usr_mainnet_member", email: "member@example.com" };
const ITERABLE_API_URL = "https://api.iterable.com";
const ITERABLE_SEND_URL = `${ITERABLE_API_URL}/api/email/target`;
const ITERABLE_TEST_KEY = "0123456789abcdef0123456789abcdef";
const SUBMISSION = { countryCode: "SG", termsVersion: SDP_TERMS.version, acceptTerms: true };
const MAINNET_ACCESS_EVENTS = [
  "sdp_api_mainnet_access_requested",
  "sdp_api_mainnet_access_request_notified",
  "sdp_api_mainnet_access_request_notify_failed",
];
const REQUESTED_FIELDS = {
  event: "sdp_api_mainnet_access_requested",
  organization_id: ORGANIZATION_ID,
  user_id: TEST_USER.id,
  country_code: "SG",
  terms_version: SDP_TERMS.version,
  foundation_contact_stated: false,
};
const REQUESTED_EVENT = ["info", REQUESTED_FIELDS];
const NOTIFIED_EVENT = [
  "info",
  { event: "sdp_api_mainnet_access_request_notified", organization_id: ORGANIZATION_ID },
];

let adminToken: string;
let memberToken: string;
let iterable: MockInstance<typeof fetch>;

async function seedOrganization(): Promise<void> {
  const db = getDb(env);
  await db
    .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
    .bind(ORGANIZATION_ID, TEST_ORG.name, TEST_ORG.slug, TEST_ORG.tier, TEST_ORG.status)
    .run();
  for (const [user, role] of [
    [{ id: TEST_USER.id, email: TEST_USER.email }, "admin"],
    [MEMBER_USER, "member"],
  ] as const) {
    await db
      .prepare("INSERT INTO users (id, email, name, status) VALUES (?, ?, ?, 'active')")
      .bind(user.id, user.email, role === "admin" ? "Ada Admin" : null)
      .run();
    await db
      .prepare(
        "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES (?, ?, ?, ?, 'active')"
      )
      .bind(`mem_${user.id}`, ORGANIZATION_ID, user.id, role)
      .run();
  }
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: TEST_USER.id,
    members: [TEST_USER.id, MEMBER_USER.id],
    productionEntitled: false,
  });
  await seedApiKeyRow(env, TEST_API_KEY, {
    ...TEST_SEEDED_API_KEY,
    grants: ALL_API_KEY_GRANTS,
  });
  adminToken = await signSeededClerkMember(env, db, TEST_USER.id, ORGANIZATION_ID);
  memberToken = await signSeededClerkMember(env, db, MEMBER_USER.id, ORGANIZATION_ID);
}

function get(token = adminToken) {
  return app.request(PATH, { headers: { Authorization: `Bearer ${token}` } }, env);
}

function post(body: unknown, authorization = `Bearer ${adminToken}`) {
  return app.request(
    PATH,
    {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env
  );
}

function notify(authorization = `Bearer ${adminToken}`) {
  return app.request(
    `${PATH}/notify`,
    { method: "POST", headers: { Authorization: authorization } },
    env
  );
}

/** Fails Iterable until the returned function restores it. */
function failIterable(): () => void {
  const answer = iterable.getMockImplementation();
  if (!answer) throw new Error("the Iterable stub is installed in beforeEach");
  iterable.mockImplementation(async (input, init) =>
    String(input) === ITERABLE_SEND_URL
      ? new Response("down", { status: 500 })
      : answer(input, init)
  );
  return () => iterable.mockImplementation(answer);
}

/** Holds Iterable's next send until `release`; `sending` settles once that send reached it. */
function holdIterable(): { sending: Promise<void>; release: () => void } {
  const answer = iterable.getMockImplementation();
  if (!answer) throw new Error("the Iterable stub is installed in beforeEach");
  let reached = (): void => undefined;
  let release = (): void => undefined;
  const sending = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  iterable.mockImplementationOnce(async (input, init) => {
    reached();
    await released;
    return answer(input, init);
  });
  return { sending, release };
}

/** Saves a send claim taken `ageMs` ago, as a send in flight (or one that died) leaves it. */
async function claimSendAgo(ageMs: number): Promise<void> {
  await getDb(env)
    .prepare("UPDATE organizations SET mainnet_request_sending_at = ? WHERE id = ?")
    .bind(new Date(Date.now() - ageMs).toISOString(), ORGANIZATION_ID)
    .run();
}

/** The organization's request columns, or null while it has not asked. */
async function storedRow() {
  const row = await getDb(env)
    .prepare(
      `SELECT jurisdiction_country_code AS country_code, terms_accepted_version AS terms_version,
              mainnet_requested_at AS requested_at,
              mainnet_requested_by_user_id AS requested_by_user_id,
              mainnet_request_notified_at AS notified_at,
              mainnet_foundation_contact_email AS foundation_contact_email,
              mainnet_use_case AS use_case
       FROM organizations WHERE id = ?`
    )
    .bind(ORGANIZATION_ID)
    .first<Record<string, string | null>>();
  return row?.requested_at ? row : null;
}

const sentEmailSchema = z.object({ dataFields: z.record(z.string(), z.unknown()) }).loose();

/** Each Iterable send: its headers, its body, and the `dataFields` the template renders. */
function sentEmails() {
  return iterable.mock.calls
    .filter(([url]) => String(url) === ITERABLE_SEND_URL)
    .map(([, init]) => {
      const body = sentEmailSchema.parse(JSON.parse(String(init?.body)));
      return {
        headers: z.record(z.string(), z.string()).parse(init?.headers),
        body,
        fields: body.dataFields,
      };
    });
}

describe("Organization mainnet access (HOO-2427)", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await seedOrganization();
    env.ITERABLE_API_URL = ITERABLE_API_URL;
    env.ITERABLE_API_KEY = ITERABLE_TEST_KEY;
    env.ITERABLE_TRANSACTIONAL_CAMPAIGN_ID = "4242";
    env.SDP_OPERATOR_EMAIL = "mainnet@example.org";
    const realFetch = globalThis.fetch;
    iterable = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) =>
        String(input) === ITERABLE_SEND_URL
          ? Response.json({ msg: "", code: "Success", params: null })
          : realFetch(input, init)
      );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.ITERABLE_API_URL = undefined;
    env.ITERABLE_API_KEY = undefined;
    env.ITERABLE_TRANSACTIONAL_CAMPAIGN_ID = undefined;
    env.SDP_OPERATOR_EMAIL = undefined;
    await clearKVStores(env);
  });

  it("records the acceptance sent with a request, so the dashboard does not ask again", async () => {
    expect((await post(SUBMISSION)).status).toBe(201);
    expect(
      await getDb(env).queryMany(
        "SELECT terms_version, accepted_by_user_id FROM organization_terms_acceptances WHERE organization_id = ?",
        [ORGANIZATION_ID]
      )
    ).toEqual([{ terms_version: SDP_TERMS.version, accepted_by_user_id: TEST_USER.id }]);
  });

  it("starts not requested and available, with the alias to contact", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({
      state: "not_requested",
      available: true,
      sandboxOnly: false,
      mainnetOnly: false,
      countryCode: null,
      request: null,
      contactEmail: "mainnet@example.org",
    });
  });

  it.each([
    ["no jurisdiction", { termsVersion: SDP_TERMS.version, acceptTerms: true }],
    ["an unknown country", { ...SUBMISSION, countryCode: "XX" }],
    ["the terms not accepted", { countryCode: "SG", termsVersion: SDP_TERMS.version }],
    ["the terms declined", { ...SUBMISSION, acceptTerms: false }],
    [
      "a Foundation contact outside solana.org",
      { ...SUBMISSION, foundationContactEmail: "bd@solana.com" },
    ],
    [
      "a Foundation contact that is not an address",
      { ...SUBMISSION, foundationContactEmail: "Jo" },
    ],
    ["a blank use case", { ...SUBMISSION, useCase: "   " }],
    ["a use case over 150 characters", { ...SUBMISSION, useCase: "a".repeat(151) }],
  ])("refuses a request with %s, recording and sending nothing", async (_, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await storedRow()).toBeNull();
    expect(sentEmails()).toHaveLength(0);
  });

  it("refuses acceptance of a terms version that is not the current one", async () => {
    const response = await post({ ...SUBMISSION, termsVersion: "2020-01-old" });
    expect(response.status).toBe(409);
    expect(await storedRow()).toBeNull();
    expect(sentEmails()).toHaveLength(0);
  });

  it("records jurisdiction and terms acceptance, emails the alias, logs both, and reads pending", async () => {
    const loggedEvents = recordLoggedEvents(MAINNET_ACCESS_EVENTS);
    const response = await post(SUBMISSION);
    expect(response.status).toBe(201);
    const data = (await response.json()).data;
    expect(data).toMatchObject({
      state: "pending",
      countryCode: "SG",
      request: {
        requestedByUserId: TEST_USER.id,
        termsVersion: SDP_TERMS.version,
        notified: true,
      },
    });

    const row = await storedRow();
    expect(row).toMatchObject({
      country_code: "SG",
      terms_version: SDP_TERMS.version,
      requested_by_user_id: TEST_USER.id,
    });
    expect(row?.notified_at).not.toBeNull();

    const [email, ...others] = sentEmails();
    expect(others).toHaveLength(0);
    expect(email?.headers["api-key"]).toBe(ITERABLE_TEST_KEY);
    expect(email?.body).toMatchObject({
      campaignId: 4242,
      recipientEmail: "mainnet@example.org",
      dataFields: {
        subject: `Mainnet access request: ${TEST_ORG.name}`,
        replyTo: TEST_USER.email,
      },
    });
    const text = String(email?.fields.body);
    const requestedAt = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    }).format(new Date(String(row?.requested_at)));
    for (const field of [
      `Organization: ${TEST_ORG.name}`,
      `Organization ID: ${ORGANIZATION_ID}`,
      `Requested by: Ada Admin (${TEST_USER.email})`,
      `Requester user ID: ${TEST_USER.id}`,
      `Requested at: ${requestedAt} UTC`,
      "Email domain: example.com",
      "Jurisdiction: Singapore (SG), self-declared",
      "Solana Foundation contact: None stated",
      "Building: Not stated",
      `Terms: Version ${SDP_TERMS.version}, accepted with the request`,
    ]) {
      expect(text).toContain(field);
    }
    const html = String(email?.fields.bodyHtml);
    expect(html).toContain("Mainnet access requested");
    expect(html).toContain(">Organization ID</td>");

    expect((await (await get()).json()).data.state).toBe("pending");
    expect(loggedEvents()).toEqual([REQUESTED_EVENT, NOTIFIED_EVENT]);
  });

  it("records the Foundation contact and what the organization builds, and emails both (PRO-2481)", async () => {
    const loggedEvents = recordLoggedEvents(MAINNET_ACCESS_EVENTS);
    const response = await post({
      ...SUBMISSION,
      foundationContactEmail: "  Jo.BD@Solana.org ",
      useCase: "  Stablecoin payouts for freelancers in Southeast Asia ",
    });
    expect(response.status).toBe(201);
    expect(await storedRow()).toMatchObject({
      foundation_contact_email: "jo.bd@solana.org",
      use_case: "Stablecoin payouts for freelancers in Southeast Asia",
    });
    const text = String(sentEmails()[0]?.fields.body);
    expect(text).toContain("Solana Foundation contact: jo.bd@solana.org");
    expect(text).toContain("Building: Stablecoin payouts for freelancers in Southeast Asia");
    expect(loggedEvents()).toEqual([
      ["info", { ...REQUESTED_FIELDS, foundation_contact_stated: true }],
      NOTIFIED_EVENT,
    ]);
  });

  it("takes an explicit null for no Foundation contact and no use case", async () => {
    const response = await post({ ...SUBMISSION, foundationContactEmail: null, useCase: null });
    expect(response.status).toBe(201);
    expect(await storedRow()).toMatchObject({ foundation_contact_email: null, use_case: null });
  });

  it("accepts a use case of exactly 150 characters", async () => {
    expect((await post({ ...SUBMISSION, useCase: "a".repeat(150) })).status).toBe(201);
  });

  it.each([
    ["test@example.com", "example.com"],
    ["someone@Gmail.com", "gmail.com (free email provider)"],
    ["someone@proton.me", "proton.me (free email provider)"],
    [null, null],
  ])("labels the requester's email domain %s for the reviewer", (email, label) => {
    expect(requesterEmailDomain(email)).toBe(label);
  });

  it("rejects request details on an organization that never asked, at the database", async () => {
    await expect(
      getDb(env)
        .prepare("UPDATE organizations SET mainnet_use_case = 'Payouts' WHERE id = ?")
        .bind(ORGANIZATION_ID)
        .run()
    ).rejects.toThrow(/organizations_mainnet_request_details_check/);
  });

  it("is a one-time request: a second submit is refused and sends nothing", async () => {
    expect((await post(SUBMISSION)).status).toBe(201);
    const again = await post({ ...SUBMISSION, countryCode: "US" });
    expect(again.status).toBe(409);
    expect((await storedRow())?.country_code).toBe("SG");
    expect(sentEmails()).toHaveLength(1);
  });

  it("records one request when two admins submit at once", async () => {
    const statuses = await Promise.all([
      post(SUBMISSION),
      post({ ...SUBMISSION, countryCode: "US" }),
    ]).then((responses) => responses.map((response) => response.status));
    expect([...statuses].sort()).toEqual([201, 409]);
    const winner = statuses[0] === 201 ? "SG" : "US";
    expect((await storedRow())?.country_code).toBe(winner);
    expect(sentEmails()).toHaveLength(1);
  });

  it("keeps a request whose email failed, for notify to send, logging the failure and the send", async () => {
    const loggedEvents = recordLoggedEvents(MAINNET_ACCESS_EVENTS);
    const restore = failIterable();
    expect((await post(SUBMISSION)).status).toBe(503);
    expect((await storedRow())?.notified_at).toBeNull();
    expect((await (await get()).json()).data.request).toMatchObject({ notified: false });
    expect(loggedEvents()).toEqual([
      REQUESTED_EVENT,
      [
        "warn",
        {
          event: "sdp_api_mainnet_access_request_notify_failed",
          organization_id: ORGANIZATION_ID,
          error_name: "AppError",
          error_code: "PROVIDER_UNAVAILABLE",
        },
      ],
    ]);
    restore();

    expect((await post({ ...SUBMISSION, countryCode: "US" })).status).toBe(409);
    const sent = await notify();
    expect(sent.status).toBe(200);
    expect((await sent.json()).data).toMatchObject({
      countryCode: "SG",
      request: { notified: true },
    });
    expect(sentEmails()).toHaveLength(2);
    expect(loggedEvents().slice(2)).toEqual([NOTIFIED_EVENT]);
  });

  it("releases the send claim when building the email fails, so notify can retry at once", async () => {
    const lookup = vi
      .spyOn(MainnetAccessRepository.prototype, "emailContext")
      .mockRejectedValueOnce(new Error("database blip"));
    expect((await post(SUBMISSION)).status).toBe(500);
    lookup.mockRestore();
    expect((await notify()).status).toBe(200);
    expect(sentEmails()).toHaveLength(1);
  });

  it("rebuilds the email on notify, so a renamed organization reads its new name", async () => {
    const restore = failIterable();
    expect((await post(SUBMISSION)).status).toBe(503);
    await getDb(env)
      .prepare("UPDATE organizations SET name = ? WHERE id = ?")
      .bind("Renamed Org", ORGANIZATION_ID)
      .run();
    restore();

    expect((await notify()).status).toBe(200);
    expect(sentEmails().at(-1)?.fields.subject).toBe("Mainnet access request: Renamed Org");
  });

  it("notifies an unsent request accepted under terms that have since changed", async () => {
    const restore = failIterable();
    expect((await post(SUBMISSION)).status).toBe(503);
    restore();
    // The acceptance on record predates the current terms, as after a terms update.
    await getDb(env)
      .prepare("UPDATE organizations SET terms_accepted_version = ? WHERE id = ?")
      .bind("2026-09-previous", ORGANIZATION_ID)
      .run();

    const sent = await notify();
    expect(sent.status).toBe(200);
    expect((await sent.json()).data).toMatchObject({
      request: { termsVersion: "2026-09-previous", notified: true },
    });
    expect(sentEmails().at(-1)?.fields.body).toContain("Version 2026-09-previous");
  });

  it("refuses to notify before a request, or once it was sent", async () => {
    expect((await notify()).status).toBe(409);
    expect((await post(SUBMISSION)).status).toBe(201);
    expect((await notify()).status).toBe(409);
    expect(sentEmails()).toHaveLength(1);
  });

  it("meters submits and notifies together, since each may call Iterable", async () => {
    // Keep all six requests in one quota window.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const statuses = [(await post(SUBMISSION)).status, (await post(SUBMISSION)).status];
    for (let attempt = 0; attempt < 4; attempt += 1) statuses.push((await notify()).status);
    expect(statuses).toEqual([201, 409, 409, 409, 409, 429]);
  });

  it("rejects a half-written request at the database", async () => {
    await expect(
      getDb(env)
        .prepare("UPDATE organizations SET mainnet_requested_at = sdp_iso_now() WHERE id = ?")
        .bind(ORGANIZATION_ID)
        .run()
    ).rejects.toThrow(/organizations_mainnet_request_whole/);
  });

  it("reads unavailable while the campaign id is not a positive integer", async () => {
    for (const campaignId of ["abc", "0", "-1", "1.5"]) {
      env.ITERABLE_TRANSACTIONAL_CAMPAIGN_ID = campaignId;
      expect((await (await get()).json()).data).toMatchObject({ available: false });
    }
    expect((await post(SUBMISSION)).status).toBe(503);
    expect(await storedRow()).toBeNull();
  });

  it.each([
    ["no alias", "SDP_OPERATOR_EMAIL", undefined],
    // A deployment mounts `placeholder` until the real alias is set.
    ["an alias that is not an address", "SDP_OPERATOR_EMAIL", "placeholder"],
    ["no Iterable API URL", "ITERABLE_API_URL", undefined],
    ["no campaign", "ITERABLE_TRANSACTIONAL_CAMPAIGN_ID", undefined],
    ["a placeholder campaign", "ITERABLE_TRANSACTIONAL_CAMPAIGN_ID", "placeholder"],
    ["a placeholder API key", "ITERABLE_API_KEY", "placeholder"],
  ] as const)(
    "reads unavailable and refuses before recording anything with %s",
    async (_, key, value) => {
      env[key] = value;
      expect((await (await get()).json()).data).toMatchObject({ available: false });
      expect((await post(SUBMISSION)).status).toBe(503);
      expect((await notify()).status).toBe(503);
      expect(await storedRow()).toBeNull();
      expect(sentEmails()).toHaveLength(0);
    }
  );

  it("reads approved once an operator sets enableProductionProject in Clerk", async () => {
    expect((await post(SUBMISSION)).status).toBe(201);
    await syncProviderAccessFromClerk(getDb(env), {
      productionProjectsAllowed: true,
      organizationId: ORGANIZATION_ID,
      clerkOrganization: {
        id: "org_clerk",
        private_metadata: { sdp: { enableProductionProject: true } },
      },
    });
    const data = (await (await get()).json()).data;
    expect(data).toMatchObject({ state: "approved", countryCode: "SG" });
    expect((await post(SUBMISSION)).status).toBe(409);
  });

  it("reads approved for an organization enabled without ever asking", async () => {
    await syncProviderAccessFromClerk(getDb(env), {
      productionProjectsAllowed: true,
      organizationId: ORGANIZATION_ID,
      clerkOrganization: {
        id: "org_clerk",
        private_metadata: { sdp: { enableProductionProject: true } },
      },
    });
    expect((await (await get()).json()).data).toMatchObject({ state: "approved", request: null });
    expect((await post(SUBMISSION)).status).toBe(409);
    expect(sentEmails()).toHaveLength(0);
  });

  it("refuses an admin naming another organization, recording nothing on either", async () => {
    const foreign = "org_mainnet_foreign";
    await getDb(env)
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(foreign, "Foreign", "foreign-org", TEST_ORG.tier, TEST_ORG.status)
      .run();
    const path = `/v1/organizations/${foreign}/mainnet-access`;
    const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

    expect((await app.request(path, { headers }, env)).status).toBe(403);
    const write = await app.request(
      path,
      { method: "POST", headers, body: JSON.stringify(SUBMISSION) },
      env
    );
    expect(write.status).toBe(403);
    expect((await app.request(`${path}/notify`, { method: "POST", headers }, env)).status).toBe(
      403
    );
    const requested = await getDb(env)
      .prepare("SELECT id FROM organizations WHERE mainnet_requested_at IS NOT NULL")
      .all();
    expect(requested.results).toEqual([]);
    expect(sentEmails()).toHaveLength(0);
  });

  it("sends an organization on a sandbox-only deployment to the production deployment", async () => {
    env.SDP_ALLOW_PRODUCTION_PROJECTS = "false";
    try {
      expect((await (await get()).json()).data).toMatchObject({
        available: false,
        sandboxOnly: true,
      });
      expect((await post(SUBMISSION)).status).toBe(403);
      expect((await notify()).status).toBe(403);
      expect(await storedRow()).toBeNull();
      expect(sentEmails()).toHaveLength(0);
    } finally {
      env.SDP_ALLOW_PRODUCTION_PROJECTS = undefined;
    }
  });

  it("lets a member who is not an admin read where it stands, and refuses the writes", async () => {
    expect((await get(memberToken)).status).toBe(200);
    expect((await post(SUBMISSION, `Bearer ${memberToken}`)).status).toBe(403);
    expect((await notify(`Bearer ${memberToken}`)).status).toBe(403);
    expect(await storedRow()).toBeNull();
  });

  it("refuses an API key, even one holding every grant", async () => {
    const authorization = `Bearer ${TEST_API_KEY.raw}`;
    const read = await app.request(PATH, { headers: { Authorization: authorization } }, env);
    expect(read.status).toBe(403);
    expect((await post(SUBMISSION, authorization)).status).toBe(403);
    expect((await notify(authorization)).status).toBe(403);
    expect(await storedRow()).toBeNull();
  });

  describe("#sdp-requests Slack posts", () => {
    const SLACK_WEBHOOK = "https://hooks.slack.com/services/T000/B000/secret";
    const operator = { operator: "ops@example.org", reason: "customer asked", ticket: "HOO-2427" };
    let slackStatus = 200;

    beforeEach(() => {
      env.SDP_REQUESTS_SLACK_WEBHOOK_URL = SLACK_WEBHOOK;
      slackStatus = 200;
      const answer = iterable.getMockImplementation();
      if (!answer) throw new Error("the Iterable stub is installed in beforeEach");
      iterable.mockImplementation(async (input, init) =>
        String(input) === SLACK_WEBHOOK
          ? new Response(slackStatus === 200 ? "ok" : "invalid_blocks", { status: slackStatus })
          : answer(input, init)
      );
    });

    afterEach(() => {
      env.SDP_REQUESTS_SLACK_WEBHOOK_URL = undefined;
    });

    /** Each post's text, flattened: the summary and every field, as Slack renders them. */
    function slackPosts(): string[] {
      return iterable.mock.calls
        .filter(([url]) => String(url) === SLACK_WEBHOOK)
        .map(([, init]) => String(init?.body));
    }

    it("posts the request with the email's details once the email is sent", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      const [posted, ...others] = slackPosts();
      expect(others).toHaveLength(0);
      for (const text of [
        "Mainnet access request",
        `wants to go live on mainnet.`,
        `*Requested by*\\nAda Admin\\n${TEST_USER.email}`,
        "*Jurisdiction*\\n🇸🇬 Singapore\\n_self-declared_",
        `\`${ORGANIZATION_ID}\``,
        "https://dashboard.clerk.com",
      ]) {
        expect(posted).toContain(text);
      }
    });

    it("posts the request while its send claim still holds it, so a correction can't post first", async () => {
      const answer = iterable.getMockImplementation();
      if (!answer) throw new Error("the Slack stub is installed in beforeEach");
      let claimedDuringPost: string | null | undefined;
      iterable.mockImplementation(async (input, init) => {
        if (String(input) === SLACK_WEBHOOK && claimedDuringPost === undefined) {
          const row = await getDb(env)
            .prepare(
              "SELECT mainnet_request_sending_at, mainnet_request_notified_at FROM organizations WHERE id = ?"
            )
            .bind(ORGANIZATION_ID)
            .first<{
              mainnet_request_sending_at: string | null;
              mainnet_request_notified_at: string | null;
            }>();
          claimedDuringPost = row?.mainnet_request_notified_at
            ? null
            : (row?.mainnet_request_sending_at ?? null);
        }
        return answer(input, init);
      });
      expect((await post(SUBMISSION)).status).toBe(201);
      expect(claimedDuringPost).toEqual(expect.any(String));
    });

    it("posts nothing while the email fails, and posts once notify sends it", async () => {
      const restore = failIterable();
      expect((await post(SUBMISSION)).status).toBe(503);
      expect(slackPosts()).toHaveLength(0);
      restore();
      expect((await notify()).status).toBe(200);
      expect(slackPosts()).toHaveLength(1);
    });

    it("keeps the request answering 201 when Slack refuses, logging the failure", async () => {
      slackStatus = 404;
      const loggedEvents = recordLoggedEvents(["sdp_api_mainnet_access_slack_post_failed"]);
      expect((await post(SUBMISSION)).status).toBe(201);
      expect((await storedRow())?.notified_at).not.toBeNull();
      expect(loggedEvents()).toEqual([
        [
          "warn",
          {
            event: "sdp_api_mainnet_access_slack_post_failed",
            organization_id: ORGANIZATION_ID,
            error_name: "SlackWebhookError",
          },
        ],
      ]);
      expect(JSON.stringify(loggedEvents())).not.toContain("secret");
    });

    it("posts corrections, even on a deployment without email", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      await correctMainnetAccess(env, {
        organizationId: ORGANIZATION_ID,
        operation: "set-country",
        countryCode: "GB",
        ...operator,
      });
      expect(slackPosts().at(-1)).toContain("~🇸🇬 Singapore~ → 🇬🇧 United Kingdom");

      env.SDP_OPERATOR_EMAIL = undefined;
      await expect(
        correctMainnetAccess(env, {
          organizationId: ORGANIZATION_ID,
          operation: "reset",
          ...operator,
        })
      ).resolves.toMatchObject({ operatorEmail: "not_configured" });
      expect(slackPosts()).toHaveLength(3);
      expect(slackPosts().at(-1)).toContain("Mainnet access request reset");
    });

    it("posts nothing without a webhook", async () => {
      env.SDP_REQUESTS_SLACK_WEBHOOK_URL = "placeholder";
      expect((await post(SUBMISSION)).status).toBe(201);
      expect(slackPosts()).toHaveLength(0);
    });
  });

  describe("operator corrections", () => {
    const operator = { operator: "ops@example.org", reason: "customer asked", ticket: "HOO-2427" };

    it("corrects the jurisdiction, keeping the terms acceptance and the request", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      await correctMainnetAccess(env, {
        organizationId: ORGANIZATION_ID,
        operation: "set-country",
        countryCode: "GB",
        ...operator,
      });
      expect((await (await get()).json()).data).toMatchObject({
        state: "pending",
        countryCode: "GB",
        request: { termsVersion: SDP_TERMS.version },
      });
    });

    it("resets a request so the organization can ask again", async () => {
      expect(
        (await post({ ...SUBMISSION, foundationContactEmail: "jo@solana.org", useCase: "Payouts" }))
          .status
      ).toBe(201);
      await correctMainnetAccess(env, {
        organizationId: ORGANIZATION_ID,
        operation: "reset",
        ...operator,
      });
      expect((await (await get()).json()).data.state).toBe("not_requested");
      expect((await post({ ...SUBMISSION, countryCode: "US" })).status).toBe(201);
      expect(await storedRow()).toMatchObject({ foundation_contact_email: null, use_case: null });
      expect(sentEmails().map((email) => email.fields.subject)).toEqual([
        `Mainnet access request: ${TEST_ORG.name}`,
        `Mainnet access request reset: ${TEST_ORG.name}`,
        `Mainnet access request: ${TEST_ORG.name}`,
      ]);
    });

    it("tells the operator address the earlier request email is out of date", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      await expect(
        correctMainnetAccess(env, {
          organizationId: ORGANIZATION_ID,
          operation: "set-country",
          countryCode: "GB",
          ...operator,
        })
      ).resolves.toMatchObject({ operatorEmail: "sent", request: { country_code: "GB" } });
      const correction = sentEmails().at(-1);
      expect(correction?.body).toMatchObject({ recipientEmail: "mainnet@example.org" });
      expect(correction?.fields.subject).toBe(`Mainnet access request corrected: ${TEST_ORG.name}`);
      for (const line of [
        "Previous jurisdiction: Singapore (SG), self-declared",
        "Corrected jurisdiction: United Kingdom (GB)",
        "Changed by: ops@example.org",
        "Ticket: HOO-2427",
      ]) {
        expect(String(correction?.fields.body)).toContain(line);
      }
    });

    it("corrects without email on a deployment that has none", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      env.SDP_OPERATOR_EMAIL = undefined;
      await expect(
        correctMainnetAccess(env, {
          organizationId: ORGANIZATION_ID,
          operation: "reset",
          ...operator,
        })
      ).resolves.toEqual({ request: null, operatorEmail: "not_configured" });
      expect(sentEmails()).toHaveLength(1);
    });

    it("keeps the correction and says so when the operator email fails", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      const restore = failIterable();
      await expect(
        correctMainnetAccess(env, {
          organizationId: ORGANIZATION_ID,
          operation: "reset",
          ...operator,
        })
      ).rejects.toThrow("The reset is saved, but emailing the operator address failed");
      restore();
      expect(await storedRow()).toBeNull();
    });

    it("keeps who accepted which terms, and when, in the audit entry of a reset", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      const requested = await storedRow();
      await correctMainnetAccess(env, {
        organizationId: ORGANIZATION_ID,
        operation: "reset",
        ...operator,
      });
      const entries = await getDb(env)
        .prepare(
          "SELECT metadata FROM audit_logs WHERE resource_type = 'organization' AND resource_id = ? ORDER BY ledger_sequence"
        )
        .bind(ORGANIZATION_ID)
        .all<{ metadata: string }>();
      expect(entries.results.map((entry) => JSON.parse(entry.metadata))).toEqual([
        expect.objectContaining({ event: "mainnet_access_requested" }),
        expect.objectContaining({
          event: "mainnet_access_corrected",
          operation: "reset",
          before: {
            countryCode: "SG",
            termsVersion: SDP_TERMS.version,
            requestedAt: requested?.requested_at,
            requestedByUserId: TEST_USER.id,
            notifiedAt: requested?.notified_at,
            foundationContactStated: false,
            useCase: null,
          },
          ticket: "HOO-2427",
        }),
      ]);
    });

    it("waits for a request email in flight, so it never lands after the correction", async () => {
      const restore = failIterable();
      expect((await post(SUBMISSION)).status).toBe(503);
      restore();

      const held = holdIterable();
      const sending = notify();
      await held.sending;
      expect((await notify()).status).toBe(409);
      const reset = { organizationId: ORGANIZATION_ID, operation: "reset", ...operator } as const;
      await expect(correctMainnetAccess(env, reset)).rejects.toThrow("being sent");

      held.release();
      expect((await sending).status).toBe(200);
      await correctMainnetAccess(env, reset);
      expect(sentEmails().map((email) => email.fields.subject)).toEqual([
        `Mainnet access request: ${TEST_ORG.name}`,
        `Mainnet access request: ${TEST_ORG.name}`,
        `Mainnet access request reset: ${TEST_ORG.name}`,
      ]);
    });

    it("sends the corrected request once a send that never finished lets go", async () => {
      const restore = failIterable();
      expect((await post(SUBMISSION)).status).toBe(503);
      restore();
      const correction = {
        organizationId: ORGANIZATION_ID,
        operation: "set-country",
        countryCode: "GB",
        ...operator,
      } as const;

      await claimSendAgo(30_000);
      expect((await notify()).status).toBe(409);
      await expect(correctMainnetAccess(env, correction)).rejects.toThrow("being sent");

      await claimSendAgo(3 * 60_000);
      await correctMainnetAccess(env, correction);
      expect((await notify()).status).toBe(200);
      expect(sentEmails().at(-1)?.fields.body).toContain("United Kingdom (GB)");
    });

    it("refuses to correct an organization that never asked", async () => {
      await expect(
        correctMainnetAccess(env, {
          organizationId: ORGANIZATION_ID,
          operation: "reset",
          ...operator,
        })
      ).rejects.toThrow("has not requested");
    });
  });

  describe("back-office job (backoffice-ops)", () => {
    const PRIVATE = [TEST_USER.email, TEST_USER.id, "SG", "Singapore", "Ada Admin"];

    it("reports a request's state without its personal details", async () => {
      expect(
        await runBackofficeCommand(env, { operation: "status", organizationId: ORGANIZATION_ID })
      ).toEqual({
        organizationId: ORGANIZATION_ID,
        operation: "status",
        requested: false,
        requestedAt: null,
        notified: null,
        termsVersion: null,
      });
      expect((await post(SUBMISSION)).status).toBe(201);
      const status = await runBackofficeCommand(env, {
        operation: "status",
        organizationId: ORGANIZATION_ID,
      });
      expect(status).toMatchObject({
        requested: true,
        notified: true,
        termsVersion: SDP_TERMS.version,
      });
      for (const value of PRIVATE) expect(JSON.stringify(status)).not.toContain(value);
    });

    it("resets a request so the organization can ask again, emailing the alias", async () => {
      expect((await post(SUBMISSION)).status).toBe(201);
      const outcome = await runBackofficeCommand(env, {
        operation: "reset",
        organizationId: ORGANIZATION_ID,
        operator: "github:oncall",
        reason: "Customer asked to start over",
        ticket: "HOO-1",
      });
      expect(outcome).toEqual({
        organizationId: ORGANIZATION_ID,
        operation: "reset",
        requested: false,
        operatorEmail: "sent",
      });
      for (const value of PRIVATE) expect(JSON.stringify(outcome)).not.toContain(value);
      expect(sentEmails().at(-1)?.fields.subject).toBe(
        `Mainnet access request reset: ${TEST_ORG.name}`
      );
      expect((await post(SUBMISSION)).status).toBe(201);
    });
  });
});
