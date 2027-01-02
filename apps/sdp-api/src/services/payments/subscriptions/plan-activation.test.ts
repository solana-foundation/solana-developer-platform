import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { type Address, address, createNoopSigner } from "@solana/kit";
import { PlanStatus, ZERO_ADDRESS } from "@solana/subscriptions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import { env } from "@/test/helpers/env";

const OWNER = address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ");
const DESTINATION = address("9wVmMF2GpxZMsJLxCv2xXWjDWVv8HtqTmKqnZxNKkYTz");
const PULLER = address("7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs");
const MINT = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
const PLAN_PDA = address("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
/** A saved send's signature, which the absence proof reads. */
const LOST_SIGNATURE =
  "DyXZZCSiBREJ8YZ5cULd7PVdKpbkhHvHJ7otbJmLJajJtRsyq1irMMqKimYeKvRmZ8Sc2qWLhKjYR4ekM8RSzkV";
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const chain = vi.hoisted(() => ({
  plan: null as null | Record<string, unknown>,
  /** The plan the next send lands. */
  landed: null as null | Record<string, unknown>,
  blockHeight: 100n,
  sends: [] as string[],
  /** Custody refuses the next signing before anything is saved. */
  refuse: false,
  /** Runs while custody signs, before the send is saved. */
  whileSigning: null as null | (() => void),
}));

vi.mock("@sdp/rpc/factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/rpc/factory")>()),
  createClusterRpc: () => ({}),
}));
vi.mock("@solana/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/subscriptions")>();
  return {
    ...actual,
    fetchMaybePlan: async () =>
      chain.plan === null ? { exists: false } : { exists: true, data: chain.plan },
    getCreatePlanOverlayInstructionAsync: async () => ({ programAddress: PLAN_PDA }),
  };
});
vi.mock("@/services/payments/recurring-payments/shared", () => ({
  derivePlanAddresses: async () => ({ owner: OWNER, planId: 1n, planPda: PLAN_PDA }),
  resolvePlanRuntime: async () => ({
    amountBaseUnits: 25_000_000n,
    mint: MINT,
    tokenProgram: TOKEN_PROGRAM,
  }),
  subscriptionProgramMetadataUri: (uri: string | null) => uri ?? "",
  confirmSubscriptionSignature: async () => {},
  // The absence proof: pending while the blockhash is live, expired after it.
  readSavedSend: async (_rpc: unknown, send: { lastValidBlockHeight: bigint }) =>
    chain.blockHeight <= send.lastValidBlockHeight ? "pending" : "expired",
  sendCustodySignedSubscriptionInstructions: async (input: {
    submissionStore: {
      persistSigned(send: {
        signature: string;
        signedTransaction: string;
        lastValidBlockHeight: string;
      }): Promise<void>;
    };
  }) => {
    if (chain.refuse) throw new Error("custody refused");
    chain.whileSigning?.();
    const signature = `sig_${chain.sends.length + 1}`;
    await input.submissionStore.persistSigned({
      signature,
      signedTransaction: "",
      lastValidBlockHeight: "150",
    });
    chain.sends.push(signature);
    chain.plan = chain.landed;
    return signature;
  },
}));

const { activateSubscriptionPlan, recoverStaleActivation } = await import("./plan-activation");
const { CustodyRuntimeTargets } = await import("@/services/custody/signing/custody-runtime-target");

function onChainPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const pad = (entry: Address) => [entry, ZERO_ADDRESS, ZERO_ADDRESS, ZERO_ADDRESS];
  return {
    owner: OWNER,
    status: PlanStatus.Active,
    data: {
      planId: 1n,
      mint: MINT,
      terms: { amount: 25_000_000n, periodHours: 720n, createdAt: 1_770_000_000n },
      endTs: 0n,
      destinations: pad(DESTINATION),
      pullers: pad(PULLER),
      metadataUri: "",
    },
    ...overrides,
  };
}

function draftPlan(
  overrides: Partial<PaymentSubscriptionPlanRow> = {}
): PaymentSubscriptionPlanRow {
  return {
    id: "psp_test",
    organization_id: "org_test",
    project_id: "prj_test",
    owner_wallet_id: "wal_owner",
    owner_address: OWNER,
    token: MINT,
    amount: "25.00",
    period_hours: 720,
    program_plan_id: "1",
    plan_pda: null,
    destination_address: DESTINATION,
    puller_wallet_id: "wal_puller",
    puller_address: PULLER,
    metadata_uri: null,
    status: "draft",
    destination_counterparty_account_id: null,
    destination_wallet_id: "wal_destination",
    program_plan_created_at: null,
    activation_signature: null,
    activation_last_valid_block_height: null,
    activation_claimed_at: null,
    activated_at: null,
    puller_custody_wallet_id: null,
    created_by: null,
    created_at: "2026-11-17T00:00:00.000Z",
    updated_at: "2026-11-17T00:00:00.000Z",
    ...overrides,
  };
}

/** A repository over one plan row that applies the same guards as the Postgres one. */
function repoFor(initial: PaymentSubscriptionPlanRow) {
  let row = initial;
  const destination = { live: true };
  const repo = {
    isDirectPlanDestinationLive: async () => destination.live,
    getPlanById: async () => row,
    claimPlanActivation: async (input: {
      claimedAt: string;
      staleBefore: string;
      pullerCustodyWalletId: string;
    }) => {
      const staleClaim =
        row.status === "activating" &&
        row.activation_claimed_at !== null &&
        parseStoredTimestamp(row.activation_claimed_at) < parseStoredTimestamp(input.staleBefore);
      if (row.status !== "draft" && !staleClaim) return null;
      row = {
        ...row,
        status: "activating",
        activation_claimed_at: input.claimedAt,
        puller_custody_wallet_id: input.pullerCustodyWalletId,
      };
      return row;
    },
    releasePlanActivationClaim: async (input: { claimedAt: string }) => {
      if (row.status !== "activating") return null;
      if (row.activation_claimed_at !== input.claimedAt) return null;
      row = { ...row, status: "draft", activation_claimed_at: null };
      return row;
    },
    recordPlanActivationSend: async (input: {
      signature: string;
      lastValidBlockHeight: string;
      claimedAt: string;
    }) => {
      if (row.status !== "activating") return null;
      if (row.activation_claimed_at !== input.claimedAt || !destination.live) return null;
      row = {
        ...row,
        status: "activation_sent",
        activation_signature: input.signature,
        activation_last_valid_block_height: input.lastValidBlockHeight,
      };
      return row;
    },
    clearPlanActivationSend: async (input: { signature: string }) => {
      if (row.status !== "activation_sent" || row.activation_signature !== input.signature) {
        return null;
      }
      row = {
        ...row,
        status: "draft",
        activation_signature: null,
        activation_last_valid_block_height: null,
        activation_claimed_at: null,
      };
      return row;
    },
    markPlanActive: async (input: {
      planPda: string;
      programPlanCreatedAt: string;
      pullerCustodyWalletId: string;
      activatedAt: string;
    }) => {
      if (!["draft", "activating", "activation_sent"].includes(row.status)) return null;
      row = {
        ...row,
        status: "active",
        plan_pda: input.planPda,
        program_plan_created_at: input.programPlanCreatedAt,
        puller_custody_wallet_id: input.pullerCustodyWalletId,
        activated_at: input.activatedAt,
      };
      return row;
    },
  };
  return {
    repo: repo as unknown as PaymentSubscriptionsRepository,
    current: () => row,
    destination,
  };
}

const ownerWallet = {
  id: "cwlt_owner",
  walletId: "wal_owner",
  publicKey: OWNER,
} as unknown as CustodyWallet;

const pullerWallet = {
  id: "cwlt_puller",
  walletId: "wal_puller",
  publicKey: PULLER,
} as unknown as CustodyWallet;

describe("activateSubscriptionPlan", () => {
  beforeEach(() => {
    // The owner wallet's custody signer; the waist's own checks have their tests.
    vi.spyOn(CustodyRuntimeTargets.prototype, "signer").mockResolvedValue(createNoopSigner(OWNER));
    chain.plan = null;
    chain.landed = onChainPlan();
    chain.blockHeight = 100n;
    chain.sends = [];
    chain.refuse = false;
    chain.whileSigning = null;
  });

  it("refuses a plan whose destination is no longer live, before custody signs", async () => {
    const { repo, current, destination } = repoFor(draftPlan());
    destination.live = false;
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("destination") });
    expect(chain.sends).toEqual([]);
    expect(current().activation_claimed_at).toBeNull();
  });

  it("saves no send when the destination is archived while custody signs", async () => {
    const { repo, current, destination } = repoFor(draftPlan());
    chain.whileSigning = () => {
      destination.live = false;
    };
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("destination") });
    expect(chain.sends).toEqual([]);
    expect(current()).toMatchObject({
      status: "draft",
      activation_signature: null,
      activation_claimed_at: null,
    });
  });

  it("refuses while another activation holds a live claim, so custody signs once", async () => {
    const claimedAt = new Date().toISOString();
    const { repo, current } = repoFor(
      draftPlan({ status: "activating", activation_claimed_at: claimedAt })
    );
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(chain.sends).toEqual([]);
    expect(current()).toMatchObject({ status: "activating", activation_claimed_at: claimedAt });
  });

  it("takes over a claim an activation died holding", async () => {
    const { repo, current } = repoFor(
      draftPlan({ status: "activating", activation_claimed_at: "2026-11-17T00:00:00.000Z" })
    );
    await activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet });
    expect(chain.sends).toEqual(["sig_1"]);
    expect(current()).toMatchObject({ status: "active", activation_signature: "sig_1" });
  });

  it("holds the plan activation_sent once its send is saved, until the plan reads back", async () => {
    // The send lands nothing this node can read yet.
    chain.landed = null;
    const { repo, current } = repoFor(draftPlan());
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(chain.sends).toEqual(["sig_1"]);
    expect(current()).toMatchObject({ status: "activation_sent", activation_signature: "sig_1" });
  });

  it("never takes over an activation_sent plan, however old its claim", async () => {
    const { repo, current } = repoFor(
      draftPlan({
        status: "activation_sent",
        activation_signature: LOST_SIGNATURE,
        activation_last_valid_block_height: "150",
        activation_claimed_at: "2026-11-17T00:00:00.000Z",
      })
    );
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(chain.sends).toEqual([]);
    expect(current().status).toBe("activation_sent");
  });

  it("frees its claim when custody refuses before a send is saved", async () => {
    chain.refuse = true;
    const { repo, current } = repoFor(draftPlan());
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet })
    ).rejects.toThrow("custody refused");
    expect(current()).toMatchObject({ status: "draft", activation_claimed_at: null });
  });

  it("sends createPlan once, saving the send first, and activates on a matching read", async () => {
    const { repo, current } = repoFor(draftPlan());
    const activated = await activateSubscriptionPlan({
      env,
      repo,
      plan: current(),
      ownerWallet,
      pullerWallet,
    });
    expect(chain.sends).toEqual(["sig_1"]);
    expect(activated).toMatchObject({
      status: "active",
      plan_pda: PLAN_PDA,
      program_plan_created_at: "1770000000",
      activation_signature: "sig_1",
    });
  });

  it("answers an active plan as it is, sending nothing", async () => {
    const { repo, current } = repoFor(draftPlan({ status: "active" }));
    await activateSubscriptionPlan({
      env,
      repo,
      plan: current(),
      ownerWallet,
      pullerWallet,
    });
    expect(chain.sends).toEqual([]);
  });

  it("refuses an archived plan and a plan with no destination", async () => {
    const archived = repoFor(draftPlan({ status: "archived" }));
    await expect(
      activateSubscriptionPlan({
        env,
        repo: archived.repo,
        plan: archived.current(),
        ownerWallet,
        pullerWallet,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const noDestination = repoFor(draftPlan({ destination_address: null }));
    await expect(
      activateSubscriptionPlan({
        env,
        repo: noDestination.repo,
        plan: noDestination.current(),
        ownerWallet,
        pullerWallet,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(chain.sends).toEqual([]);
  });

  it("refuses a plan whose collector wallet no longer holds its collector address", async () => {
    const { repo, current } = repoFor(draftPlan());
    const moved = { ...pullerWallet, publicKey: DESTINATION } as CustodyWallet;
    await expect(
      activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet: moved })
    ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("collector") });
    expect(chain.sends).toEqual([]);
  });

  it("refuses a plan with no puller, or with its owner as puller, before signing", async () => {
    for (const [plan, puller] of [
      [draftPlan({ puller_wallet_id: null, puller_address: null }), null],
      [draftPlan({ puller_wallet_id: "wal_owner", puller_address: OWNER }), ownerWallet],
    ] as const) {
      const { repo, current } = repoFor(plan);
      await expect(
        activateSubscriptionPlan({ env, repo, plan: current(), ownerWallet, pullerWallet: puller })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(current().status).toBe("draft");
    }
    expect(chain.sends).toEqual([]);
  });

  it("answers the plan a concurrent activation already made active", async () => {
    chain.plan = onChainPlan();
    const { repo, current } = repoFor(draftPlan());
    const markPlanActive = repo.markPlanActive.bind(repo);
    // Another request activates it first, so this one's compare-and-swap matches nothing.
    repo.markPlanActive = async (input) => {
      await markPlanActive(input);
      return null;
    };
    const activated = await activateSubscriptionPlan({
      env,
      repo,
      plan: current(),
      ownerWallet,
      pullerWallet,
    });
    expect(activated.status).toBe("active");
    expect(chain.sends).toEqual([]);
  });

  it("adopts a plan a lost reply already landed, without sending again", async () => {
    chain.plan = onChainPlan();
    const { repo, current } = repoFor(
      draftPlan({
        status: "activation_sent",
        activation_signature: LOST_SIGNATURE,
        activation_last_valid_block_height: "150",
        activation_claimed_at: "2026-11-17T00:00:00.000Z",
      })
    );
    const activated = await activateSubscriptionPlan({
      env,
      repo,
      plan: current(),
      ownerWallet,
      pullerWallet,
    });
    expect(chain.sends).toEqual([]);
    expect(activated.status).toBe("active");
  });

  it("waits while a saved send's blockhash is live, then clears it and sends again once it expired", async () => {
    const { repo, current } = repoFor(
      draftPlan({
        status: "activation_sent",
        activation_signature: LOST_SIGNATURE,
        activation_last_valid_block_height: "150",
        activation_claimed_at: "2026-11-17T00:00:00.000Z",
      })
    );
    await expect(
      activateSubscriptionPlan({
        env,
        repo,
        plan: current(),
        ownerWallet,
        pullerWallet,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(chain.sends).toEqual([]);

    chain.blockHeight = 151n;
    const activated = await activateSubscriptionPlan({
      env,
      repo,
      plan: current(),
      ownerWallet,
      pullerWallet,
    });
    expect(chain.sends).toEqual(["sig_1"]);
    expect(activated).toMatchObject({ status: "active", activation_signature: "sig_1" });
  });

  it.each([
    ["owner", { owner: DESTINATION }],
    ["status", { status: PlanStatus.Sunset }],
    [
      "destinations",
      {
        data: {
          ...(onChainPlan().data as object),
          destinations: [OWNER, ZERO_ADDRESS, ZERO_ADDRESS, ZERO_ADDRESS],
        },
      },
    ],
    [
      "pullers",
      {
        data: {
          ...(onChainPlan().data as object),
          pullers: [PULLER, DESTINATION, ZERO_ADDRESS, ZERO_ADDRESS],
        },
      },
    ],
    [
      "amount",
      {
        data: {
          ...(onChainPlan().data as object),
          terms: { amount: 1n, periodHours: 720n, createdAt: 1n },
        },
      },
    ],
  ])("never adopts an on-chain plan whose %s differs", async (field, overrides) => {
    chain.plan = onChainPlan(overrides);
    const { repo, current } = repoFor(draftPlan());
    await expect(
      activateSubscriptionPlan({
        env,
        repo,
        plan: current(),
        ownerWallet,
        pullerWallet,
      })
    ).rejects.toMatchObject({ code: "CONFLICT", details: { field } });
    expect(current().status).toBe("draft");
  });
});

describe("recoverStaleActivation", () => {
  const rpc = {} as never;
  const stale = (overrides: Partial<PaymentSubscriptionPlanRow> = {}) =>
    draftPlan({
      status: "activating",
      activation_claimed_at: "2026-11-17T00:00:00.000Z",
      puller_custody_wallet_id: "cwlt_puller",
      ...overrides,
    });
  const withSend = {
    status: "activation_sent",
    activation_signature: LOST_SIGNATURE,
    activation_last_valid_block_height: "150",
  } as const;

  beforeEach(() => {
    chain.plan = null;
    chain.blockHeight = 100n;
    chain.sends = [];
  });

  it("releases a claim that saved no send back to draft", async () => {
    const { repo, current } = repoFor(stale());
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("released");
    expect(current()).toMatchObject({ status: "draft", activation_claimed_at: null });
  });

  it("leaves a saved send whose blockhash is still live", async () => {
    const { repo, current } = repoFor(stale(withSend));
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("pending");
    expect(current()).toMatchObject({
      status: "activation_sent",
      activation_signature: LOST_SIGNATURE,
    });
  });

  it("clears a saved send that provably never landed back to draft", async () => {
    chain.blockHeight = 151n;
    const { repo, current } = repoFor(stale(withSend));
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("cleared");
    expect(current()).toMatchObject({
      status: "draft",
      activation_signature: null,
      activation_claimed_at: null,
    });
  });

  it("makes a plan active from a plan account with its terms", async () => {
    chain.plan = onChainPlan();
    const { repo, current } = repoFor(stale(withSend));
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("activated");
    expect(current()).toMatchObject({
      status: "active",
      plan_pda: PLAN_PDA,
      program_plan_created_at: "1770000000",
      puller_custody_wallet_id: "cwlt_puller",
    });
    expect(chain.sends).toEqual([]);
  });

  it("returns a plan whose claim saved no collector to draft, for a person's activate retry", async () => {
    chain.plan = onChainPlan();
    const { repo, current } = repoFor(stale({ ...withSend, puller_custody_wallet_id: null }));
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("returned");
    expect(current()).toMatchObject({
      status: "draft",
      activation_signature: null,
      activation_claimed_at: null,
    });
    expect(chain.sends).toEqual([]);
  });

  it("never adopts a plan account with other terms: it returns the plan to draft for a person", async () => {
    chain.plan = onChainPlan({ owner: DESTINATION });
    const { repo, current } = repoFor(stale(withSend));
    expect(await recoverStaleActivation({ repo, rpc, plan: current() })).toBe("returned");
    expect(current()).toMatchObject({
      status: "draft",
      plan_pda: null,
      activation_signature: null,
      activation_last_valid_block_height: null,
      activation_claimed_at: null,
    });
    expect(chain.sends).toEqual([]);
  });

  it("refuses a plan that is not in flight", async () => {
    const { repo, current } = repoFor(draftPlan());
    await expect(recoverStaleActivation({ repo, rpc, plan: current() })).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
    });
  });
});
