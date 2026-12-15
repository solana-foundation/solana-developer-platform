import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { errorResponseSchema, successResponseSchema, withOpenApi } from "@/openapi/schemas/base";
import {
  earnCorePositionDetailSchema,
  earnDiscoveryResponseSchema,
  earnPositionsResponseSchema,
} from "@/openapi/schemas/earn-core";
import {
  EARN_DEVNET_USDC_MINT,
  EARN_EXAMPLE_IDS,
  EARN_OWNER_ADDRESS_EXAMPLE,
  EARN_POSITION_DETAIL_EXAMPLE,
} from "@/openapi/schemas/earn-examples";
import {
  EARN_OPERATION_EXAMPLES,
  operationResponseExample,
} from "@/openapi/schemas/earn-operation-examples";
import {
  earnDashboardDiscoveryQuerySchema,
  earnDiscoveryQuerySchema,
  earnPositionParamsSchema,
  earnPositionQuerySchema,
  earnPositionsQuerySchema,
} from "@/routes/earn/core/read-schemas";
import { prepareEarnDepositSchema, prepareEarnWithdrawalSchema } from "@/routes/earn/core/schemas";
import { earnDepositConflictResponse, earnErrorResponses } from "./earn-errors";
import { EARN_GROUPS } from "./earn-groups";
import { DOCS_GROUP, jsonContent } from "./helpers";
import { operationWriteHeaders } from "./operation-headers";

/** Shared core contract; publication follows Earn's release channel. */
export function registerEarnCorePaths(registry: OpenAPIRegistry, publicOnly = false) {
  const security: Array<Record<string, string[]>> = publicOnly
    ? [{ apiKeyAuth: [] }]
    : [{ apiKeyAuth: [] }, { clerkBearerAuth: [] }];
  const common = {
    tags: ["Earn"],
    [DOCS_GROUP]: EARN_GROUPS.core,
    security,
  };
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/discovery",
    operationId: "discoverEarnStrategies",
    summary: "Discover strategies",
    description:
      "Lists the strategies SDP offers for deposit, with their rates and capabilities. Hidden providers are excluded even when their catalogue rows remain indexed. Jupiter Lend includes the admitted mainnet USDC and USDT markets; their sandbox copies are browse-only. Mainnet strategies require at least $10M in the latest stored provider-reported USD TVL; missing, invalid or out-of-date TVL is not eligible. A figure counts for 15 minutes when the five-minute metrics refresh covers the strategy and 2 hours otherwise; an older figure refuses new deposits until a refresh succeeds. Devnet test vaults are exempt, but mainnet previews use the mainnet rule. Catalogue ingestion normally runs hourly. Visibility changes to indexed rows apply without waiting for ingestion; responses permit 30 seconds of private caching. Hiding a provider does not restrict existing-position withdrawals. rate.value is the provider-reported APY as a decimal fraction. A null rate is unknown, so don't show it as 0%. includeCatalogueOnly=true also lists indexed strategies that take no new deposits, with capabilities.deposit false and depositUnavailableReason catalogue_only, including strategies below the TVL floor or without a valid, current figure. The TVL decision uses the latest successful catalogue or metrics snapshot, not an on-demand provider read. Preparation, submit and worker broadcast recheck the latest stored figure. Preparation and submit return 400 BAD_REQUEST with details.reason catalogue_only when the strategy no longer qualifies; details.catalogueReason is off_shelf, missing_tvl, stale_tvl or low_tvl. An already accepted deposit records DEPOSIT_REFUSED and SDP will not broadcast it; exposed signed bytes remain under observation until their outcome is known. Withdrawals do not check the deposit TVL floor. On production projects, a strategy the organization's declared jurisdiction doesn't admit (including no declaration, or provider terms SDP hasn't reviewed) has depositUnavailableReason region_unavailable, and a deposit into it returns 403. Preparing a deposit still checks each wallet's admission live.",
    request: {
      query: publicOnly ? earnDiscoveryQuerySchema : earnDashboardDiscoveryQuerySchema,
    },
    responses: {
      200: { description: "One catalogue page", content: jsonContent(earnDiscoveryResponseSchema) },
      ...earnErrorResponses([400, 401, 403, 429, 500, 503]),
    },
  });
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/positions",
    operationId: "listEarnCorePositions",
    summary: "List positions",
    description:
      "Lists one wallet's positions, or every position the key can see. Pass ownerAddress for one wallet or walletId for one SDP custody wallet. Without either, sourceType=address or sourceType=wallet narrows the page. With one owner filter, discover=true adds the wallet's holdings in integrated strategies that SDP didn't open, without importing ownership or inventing acquisition history. SDP leaves out a live value it can't read instead of showing zero. Each position reports costBasis, its net principal, and earned, its live value minus that principal. Both are in the deposit token and null whenever SDP can't state them exactly. includeSummary=true totals everything the filter selects, and costBasisKnown and costBasisCoverage mark where earnings history is unknown. Shares in a pending queued withdrawal leave shares, tokenValue and the totals, so follow them through the withdrawal operation. A held intermediate token stays visible as parIntermediate. A holding drops out once SDP closes it: after a full exit, or when a read finds it empty with nothing pending. Pages still fill up: hasMore=true means limit holdings and a non-null nextCursor." +
      "\n\nPositions sort by creation time, newest first, with ties broken by descending position ID. Discovered holdings sort by the strategy's catalogue timestamp and return createdAt as null.",
    request: { query: earnPositionsQuerySchema },
    responses: {
      200: {
        description: "One holding page and optional scope summary",
        content: jsonContent(earnPositionsResponseSchema),
      },
      ...earnErrorResponses([400, 401, 403, 429, 500, 503]),
    },
  });
  registry.registerPath({
    ...common,
    method: "get",
    path: "/v1/earn/positions/{positionId}",
    operationId: "getEarnPosition",
    summary: "Get a position",
    description:
      "Returns one position, with the same fields and live values as the positions list. Pass any position ID the list returns, including a holding found with discover=true. You don't need a wallet filter. The authenticated project and environment still control what you can see. SDP verifies a discovered holding live without importing it or inventing acquisition history. If SDP already tracks it, the response includes the tracked position ID, pending queued withdrawals included. An unknown or inaccessible position returns 404. A tracked position leaves out live values SDP can't read instead of showing zero. A discovered holding SDP can't verify returns 503. afterMovementIds reads the balance from a point that includes those movements. Each movement must belong to this position, or the read returns 404. With afterMovementIds, balanceReadContext returns the accepted movement IDs and the minimumSlot for reading the funding wallet's balance at the same point. minimumSlotMovementId is the accepted movement that sets this position's highest slot floor. After a full exit, the read still returns the closed position with its closedAt, so the first refresh can remove the empty holding. Reading never prepares, signs or submits a transaction.",
    request: {
      params: earnPositionParamsSchema,
      query: earnPositionQuerySchema,
    },
    responses: {
      200: {
        description: "One visible position with available live values",
        content: jsonContent(
          successResponseSchema(
            withOpenApi(earnCorePositionDetailSchema, { example: EARN_POSITION_DETAIL_EXAMPLE })
          )
        ),
      },
      ...earnErrorResponses([400, 401, 403, 404, 429, 500, 503]),
    },
  });
  for (const direction of ["deposit", "withdraw"] as const) {
    const response = operationResponseExample(EARN_OPERATION_EXAMPLES[direction]);
    const errors = earnErrorResponses([401, 403, 404, 409, 422, 429, 500, 501, 503]);
    if (direction === "deposit") errors[409] = earnDepositConflictResponse;
    registry.registerPath({
      ...common,
      method: "post",
      path: `/v1/earn/${direction}`,
      operationId: direction === "deposit" ? "prepareEarnDeposit" : "prepareEarnWithdrawal",
      summary: direction === "deposit" ? "Prepare a deposit" : "Prepare a withdrawal",
      description:
        direction === "deposit"
          ? "Prepares a deposit and returns an operation to review, sign and submit. Send strategyId, source.ownerAddress and the amount. The wallet doesn't need to be registered with SDP. The sign_transaction next action holds the unsigned transaction. Have the owner's wallet sign its exact message, then send signedTransaction with actionId and version to POST /v1/operations/{operationId}/submit. Preparing never signs or broadcasts anything. Mainnet strategies must be on the Earn shelf and have at least $10M in the latest stored provider-reported USD TVL. Missing, invalid or out-of-date TVL refuses new deposits. A figure counts for 15 minutes when the five-minute metrics refresh covers the strategy and 2 hours otherwise; an older figure refuses new deposits until a refresh succeeds. SDP rechecks that policy at preparation, submit and before SDP broadcasts or requests provider execution. Preparation and submit return 400 BAD_REQUEST with details.reason catalogue_only on refusal, and details.catalogueReason says why: off_shelf (not on the Earn shelf), missing_tvl (no valid figure), stale_tvl (the latest figure is past its window) or low_tvl (below the floor). A refusal at the worker check records DEPOSIT_REFUSED. SDP stops new sends and keeps tracking any exposed transaction. Devnet test vaults are exempt, and withdrawals do not check the deposit TVL floor. On mainnet, fund an atomically settling deposit with USDC, USDG, PYUSD or USDT. If the funding mint differs from the strategy's deposit mint, SDP builds one transaction and returns terms.swap.quotedOutput and terms.swap.depositAmount for review. Excess swap output stays in the wallet. If both instructions cannot fit in one transaction, preparation fails before signing. Use the strategy's deposit mint for purchases that settle later or on devnet. A funding swap for a purchase that settles later returns 400 BAD_REQUEST with details.reason swap_requires_atomic_deposit. An SDP custody wallet can send source.walletId instead. Its next action is then submit. Submit without signedTransaction. Follow nextAction for any approval at the custodian. Async custodians broadcast the transaction themselves. After an uncertain response, retry with the original Idempotency-Key and body." +
            "\n\nWhere an issuer requires wallet eligibility, SDP checks the sender at preparation and again before SDP broadcasts or requests provider execution. During async approval it rechecks permission alone. If the fund requires an on-chain credential, the sender must hold an active one. A missing, burned or frozen credential blocks a new deposit. So does a freeze on the selected fund for that wallet, whether the issuer reports it or the wallet's fund token account is frozen on-chain. If the wallet is ineligible, preparation returns 409 CONFLICT with details.reason deposit_ineligible. The response identifies the owner and provider without disclosing the underlying restriction. Wait until eligibility changes before retrying with the same Idempotency-Key and body. If SDP cannot verify issuer or chain state, preparation returns 503 and SDP waits for verification before sending a new request. Withdrawals skip this check." +
            "\n\nFor custody wallets, feeSponsored describes a direct deposit. Funding swaps qualify separately. Sponsorship covers the network fee and eligible account rent. Trading fees still apply. Check terms.fees for the payer when quoted. Sponsored swaps use only approved venues. If no eligible route fits, preparation fails without switching the fee to the wallet. If SDP can't verify the route, preparation returns 503." +
            "\n\nIf either instruction fails on-chain, both roll back. The network can still charge its transaction fee. A funding swap on devnet returns 400 BAD_REQUEST with details.reason swap_requires_mainnet before contacting Jupiter. Other swap funding refusals can report invalid_swap_amount, swap_route_unavailable, atomic_swap_route_unavailable, atomic_swap_deposit_too_large, or slippage_exceeded in details.reason. Use a valid token amount, select a different funding token, or use the strategy's deposit token. For a slippage refusal, get a fresh quote. Provider outages return 503." +
            "\n\nThe vault exposure cap counts deposits across all organizations, including pending deposits, in the strategy's deposit token. Once SDP verifies a finalized payout in that token, it reduces only deposits on that position that settled before the withdrawal request, down to zero. If a deposit would exceed an enforced cap, preparation returns 409 VAULT_EXPOSURE_CAP. SDP checks again before broadcasting or requesting provider execution. A refusal then reports DEPOSIT_REFUSED on the operation. You can still withdraw." +
            "\n\nOn a production project, a deposit the organization's declared jurisdiction doesn't admit returns 403 FORBIDDEN with details.reason region_unavailable. details.jurisdictionReason says why: jurisdiction_undeclared (the organization declared no jurisdiction), jurisdiction_prohibited (the provider's terms exclude it), jurisdiction_sanctioned, or terms_unreviewed (SDP has not reviewed the provider's terms). Withdrawals never check jurisdiction." +
            "\n\nWhen SDP configures a deposit limit for a project and input mint, the allowance covers all API keys in the project. Each committed owner-address preparation counts once in the rolling window, even if it is never signed. Idempotent replay does not add volume. A deposit that would exceed an enforced limit returns 409 PARTNER_DEPOSIT_LIMIT before SDP returns a transaction to sign. If SDP cannot read usage for an enforced limit, preparation returns 503. With a shadow limit, preparation continues." +
            "\n\nShow terms.estimate as estimated shares. The deposit includes any terms.providerFee in deposit tokens, even with a funding swap. Only an explicit zero means no provider fee. An omitted fee is unknown. Use the funding token's precision. Invalid amounts and deposits below the provider minimum or above the provider's remaining capacity return 400 BAD_REQUEST. Kamino checks the deposit after fees and share rounding. Jupiter Lend requires at least 0.00001 USDC or USDT. A protected deposit must yield a positive minimum share amount."
          : "Prepares a withdrawal from a position and returns an operation to review, sign and submit. The position sets the strategy and the owner. amount.kind is all, shares, token or intermediate. With amount.kind token, an amount above the position's live value, worth less than one share unit, or outside the supported range or precision returns 400 BAD_REQUEST. SDP prepares the best open route itself: the instant exit, else a delayed one (a provider order, a redemption at par or a queued withdrawal). terms.selectedOptionId names it, and intent.route keeps what the request asked for. terms.options lists it first, then every other route open right now, each with its settlement and estimate. To take another route, send its id as route (direct, provider_order, operator_redemption or solver_queue), or for an SDP custody wallet call POST /v1/operations/{operationId}/refresh with it as optionId. A named route that's closed returns 400 with its reason, and SDP never swaps in another. When the instant route's build finds the vault can't pay it right now, for any amount.kind but shares, the 400 has details.reason withdrawal_route_unavailable, details.route (the route tried) and details.routes, the other open routes to name instead. An exit SDP can't read returns 503 rather than falling back to a slower one. If SDP can't fit the withdrawal in one Solana transaction, preparation returns 400 BAD_REQUEST with details.reason transaction_too_large before anything is signed. With feePayer set, retry without it. nextAction is select_option only when the position holds a recovery, which pays nothing, so SDP doesn't pick for you. With amount.kind all, an expired solver escrow can offer a recovery option, even at a zero share balance. Recovery prepares a new transaction that returns the escrowed shares. Once it lands, the original withdrawal reads cancelled, with no payout. It checks up to three recorded requests, oldest first, and offers the first live escrow that can still be recovered, skipping closed requests and requests that are no longer expired. If all three are stale and more remain, the recovery option is left out and the other withdrawal routes still work. Preparation returns 503 SERVICE_UNAVAILABLE only when no route is left. A tracked operator_redemption request can offer release_current_redemption, even with no free shares or intermediate token. SDP never selects it for you, even when it's the only option. Selecting it authorizes releasing the wallet's current pending redemption when the transaction executes, including any replacement request. The release leaves the intermediate token available in the wallet, returns no shares, pays out no deposit token and never rewrites an older withdrawal. Its completed result has settlementOutcome recovered and settledAmount null, and position.parIntermediate reports the live balances. A release that never lands fails with TRANSACTION_EXPIRED once its blockhash expires. Preparing never signs or broadcasts anything. A queued request is not a payout, so track the operation through settlement." +
            "\n\nFor direct custody withdrawals, the position's feeSponsored indicates whether SDP can pay the network fee and eligible account rent. Check terms.fees for the payer when quoted." +
            "\n\nA token amount sizes the shares to redeem. Show terms.estimate as estimated proceeds, already net of any quoted terms.providerFee or queue discount. Only an explicit zero in terms.providerFee.value means no provider fee. An omitted fee is unknown. Only result.settledAmount with settlementOutcome delivered reports a verified payout. Use all to exit the whole position. A positive remainder below terms.minimumRemainingShares may be too small to withdraw on this route." +
            "\n\nWithdrawal limits vary by route. Kamino checks each redemption after fees against the vault's current minimum. Idle funds and the first reserve count together. Jupiter Lend requires a payout of at least 0.00001 USDC or USDT. SDP checks that available funds cover the highest payout Jupiter Lend's rounded rates allow. For terms.minimumRemainingShares, SDP uses the lowest price consistent with those rates. A smaller balance may still qualify at execution. A queue can require a minimum number of shares. If every route refuses the amount, preparation returns 400 BAD_REQUEST with the reasons.",
      request: {
        headers: operationWriteHeaders(publicOnly, {
          key: "required",
          serverErrors: "rerun",
          committedServerErrors: "store",
          recovery: "record",
        }),
        body: {
          required: true,
          content: jsonContent(
            withOpenApi(
              direction === "deposit" ? prepareEarnDepositSchema : prepareEarnWithdrawalSchema,
              {
                example:
                  direction === "deposit"
                    ? {
                        strategyId: EARN_EXAMPLE_IDS.strategy,
                        source: { ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE },
                        amount: {
                          mint: EARN_DEVNET_USDC_MINT,
                          value: "100",
                        },
                      }
                    : { positionId: EARN_EXAMPLE_IDS.position, amount: { kind: "all" } },
              }
            )
          ),
        },
      },
      responses: {
        200: { description: "Previously prepared operation", content: jsonContent(response) },
        202: {
          description: "Prepared operation. Review, sign and submit the returned action.",
          content: jsonContent(response),
        },
        400: {
          description:
            direction === "deposit"
              ? "Bad request. If a deposit funded in the strategy's deposit token cannot fit in one Solana transaction, details.reason is transaction_too_large. If you set feePayer, retry without it."
              : "Error",
          content: jsonContent(errorResponseSchema),
        },
        ...errors,
      },
    });
  }
}
