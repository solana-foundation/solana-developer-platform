//! Decimal token amounts in a request, rewritten in base units before the request compiles. The
//! service reads the mints in one call, and the planner's later read of them comes from the cache.
//! A mint that an implementation binds to an output resolves first, with the amounts at zero. Those
//! reads are live, so the plan reads the same accounts from the cache.

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_compiler::{
    bound_outputs, decimal_mints, mint_decimals, with_base_units, with_zero_amounts, BoundMint, BoundOutput, Catalog,
    CompiledIntent, MintAccount, MintDecimals,
};
use sdp_intents_planner::{BoundOutputSearch, BoundOutputStep, Payers};
use sdp_intents_spec::Address;
use serde_json::Value;

use crate::ServiceError;

/// The most account reads that resolving one bound output takes, one for each `hasOne` level.
const MAX_RESOLVE_ROUNDS: usize = 6;

/// `request` with each `{ "decimal": … }` amount in the base units of its mint. `payers` are the
/// payers of a request that holds one intent. A plan request states its own.
pub async fn in_base_units(
    chain: &CachedRpc,
    catalog: &Catalog,
    request: &Value,
    payers: Option<Payers<'_>>,
) -> Result<Value, ServiceError> {
    let bound = bound_mints(chain, catalog, request, payers).await?;
    let mints = decimal_mints(request, catalog, &bound);

    if mints.is_empty() {
        return with_base_units(request, catalog, &bound, &[])
            .map_err(|report| ServiceError::compile(&report, &request.to_string()));
    }

    let accounts = chain.accounts(&mints, Freshness::Live).await?;
    let decimals = mints
        .iter()
        .zip(&accounts)
        .map(|(mint, account)| {
            let account = account.as_ref().map(|account| MintAccount { owner: &account.owner, data: &account.data });

            mint_decimals(mint, account).map(|decimals| MintDecimals { mint: *mint, decimals }).ok_or_else(|| {
                ServiceError::refused(
                    "notAMint",
                    format!(
                        "{} is not a mint, so an amount of it has no decimals",
                        sdp_intents_client::json::base58(mint)
                    ),
                )
            })
        })
        .collect::<Result<Vec<_>, _>>()?;

    with_base_units(request, catalog, &bound, &decimals)
        .map_err(|report| ServiceError::compile(&report, &request.to_string()))
}

/// The address of each output that a decimal amount takes its mint from.
async fn bound_mints(
    chain: &CachedRpc,
    catalog: &Catalog,
    request: &Value,
    payers: Option<Payers<'_>>,
) -> Result<Vec<BoundMint>, ServiceError> {
    let outputs = bound_outputs(request, catalog);

    if outputs.is_empty() {
        return Ok(Vec::new());
    }

    let zeroed = with_zero_amounts(request, catalog).to_string();
    let compile_error = |report| ServiceError::compile(&report, &zeroed);
    let mut mints = Vec::new();

    if request.get("intents").is_some() {
        let plan = catalog.compile_plan(&zeroed).map_err(compile_error)?;
        let payers = Payers { fee: &plan.payers.fee, rent: &plan.payers.rent };

        for bound in outputs {
            let intent = plan.intents.get(bound.intent).ok_or_else(missing_intent)?;
            mints.push(BoundMint { bound, mint: resolve(chain, intent, payers, bound).await? });
        }
    } else {
        let intent = catalog.compile_intent(&zeroed).map_err(compile_error)?;
        let payers = payers.ok_or_else(|| {
            ServiceError::refused("noPayers", "the amount's mint is a bound output, which resolves only in a plan")
        })?;

        for bound in outputs {
            mints.push(BoundMint { bound, mint: resolve(chain, &intent, payers, bound).await? });
        }
    }

    Ok(mints)
}

/// Resolves the intent's recipe until the account of the output has an address.
async fn resolve(
    chain: &CachedRpc,
    intent: &CompiledIntent<'_>,
    payers: Payers<'_>,
    bound: BoundOutput,
) -> Result<Address, ServiceError> {
    let documents =
        [intent.interface.bytes.as_slice(), intent.implementation.bytes.as_slice(), intent.bytes.as_slice()];
    let mut search = BoundOutputSearch::new(documents, payers, bound.output)?;

    for _ in 0..MAX_RESOLVE_ROUNDS {
        match search.step()? {
            BoundOutputStep::Found(address) => return Ok(address),
            BoundOutputStep::Missing(missing) => {
                let fetched = chain.accounts(&missing, Freshness::Live).await?;
                search.insert_fetched(&missing, fetched);
            }
        }
    }

    Err(ServiceError::refused(
        "unresolved",
        format!("the account of output {} needs more than {MAX_RESOLVE_ROUNDS} reads", bound.output),
    ))
}

fn missing_intent() -> ServiceError {
    ServiceError::refused("invalidIntent", "a bound output names an intent that the plan does not hold")
}
