//! An inner intent for the ring program: planned by the SDP planner from the state that the spend
//! before it leaves, then turned into the registry's `check_intent` call
//! (`sdp_intents_client::check_call`). Nothing here knows which intent it plans.

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::check_call::{self, CheckInstruction};
use sdp_intents_compiler::Catalog;
use sdp_intents_planner::{
    Account, AccountMap, Budget, IntentDocuments, Payers, Plan, PlanRequest, Planner, ShieldedLeg, Simulation, Step,
    Transaction,
};
use sdp_intents_spec::{AccountRole, Address as SpecAddress};
use solana_address::Address;
use solana_instruction::AccountMeta;

/// The interfaces and implementations of `intents/definitions` that the spike plans.
const DEFINITIONS: [&str; 6] = [
    "interfaces/vault.deposit/1.0.0.json",
    "interfaces/vault.withdraw/1.0.0.json",
    "implementations/kamino-deposit/1.0.0.json",
    "implementations/kamino-withdraw/1.0.0.json",
    "implementations/jupiter-lend-deposit/1.0.0.json",
    "implementations/jupiter-lend-withdraw/1.0.0.json",
];

/// A spend's public legs, which the inner intent runs after.
#[derive(Clone, Debug, Default)]
pub struct Legs {
    pub withdrawals: Vec<ShieldedLeg>,
    pub deposits: Vec<ShieldedLeg>,
}

/// A plan, and the state that the spend before it leaves, which the plan's simulations start from.
pub struct Planned {
    pub plan: Plan,
    pub state: Vec<(SpecAddress, Account)>,
}

/// What `account`, a token account, gains when the planned transaction runs after the spend: a
/// quote of what the intent returns, from the planner's own simulation state.
pub async fn quote(chain: &CachedRpc, planned: &Planned, account: SpecAddress) -> Result<u64, String> {
    let before = match planned.state.iter().find(|(address, _)| *address == account) {
        Some((_, projected)) => Some(projected.clone()),
        None => chain.accounts(&[account], Freshness::Live).await.map_err(text)?.into_iter().next().flatten(),
    };
    // The plan's budget is what its own simulation measured, and a quote runs on newer state.
    let transaction = Transaction { budget: Budget::MAXIMUM, ..planned.plan.transaction.clone() };
    let simulation = Simulation { transaction, observe: vec![account], fixed: None, state: planned.state.clone() };
    let result = chain.simulate(&simulation, &AccountMap::default()).await.map_err(text)?;

    if let Some(error) = result.error {
        let logs = result.logs.iter().rev().take(12).rev().cloned().collect::<Vec<_>>().join("\n");

        return Err(format!("the quote failed: {error}\n{logs}"));
    }

    let after = result.accounts.into_iter().next().flatten();
    let amount = |account: Option<Account>| account.and_then(|account| token_amount(&account.data)).unwrap_or(0);

    amount(after).checked_sub(amount(before)).ok_or_else(|| "the account loses tokens".to_owned())
}

fn token_amount(data: &[u8]) -> Option<u64> {
    data.get(64..72).and_then(|bytes| bytes.first_chunk::<8>()).map(|amount| u64::from_le_bytes(*amount))
}

/// The registry's `check_intent` for one planned intent: its data, and its accounts as the ring
/// program passes them.
pub struct CheckCall {
    pub data: Vec<u8>,
    pub accounts: Vec<AccountMeta>,
}

pub fn catalog() -> Result<Catalog, String> {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions/solana.org/");
    let publisher =
        sdp_intents_registry_client::organization_address("solana.org").map_err(|_| "no organization address")?;
    let mut catalog = Catalog::default().with_publisher("solana.org", publisher);

    for path in DEFINITIONS {
        let text = std::fs::read_to_string(format!("{root}{path}")).map_err(|cause| format!("{path}: {cause}"))?;
        let compiled = match path.starts_with("interfaces/") {
            true => catalog.compile_interface(&text).map(drop),
            false => catalog.compile_implementation(&text).map(drop),
        };
        compiled.map_err(|report| format!("{path}: {}", report.render(path, &text)))?;
    }

    Ok(catalog)
}

/// Plans `request`, a plan request in JSON with one intent, after a spend with `withdrawals`.
pub async fn plan(chain: &CachedRpc, catalog: &Catalog, request: &str, legs: &Legs) -> Result<Planned, String> {
    let compiled = catalog.compile_plan(request).map_err(|report| report.render("request", request))?;
    let request = PlanRequest {
        intents: compiled
            .intents
            .iter()
            .map(|intent| IntentDocuments {
                interface: &intent.interface.bytes,
                implementation: &intent.implementation.bytes,
                intent: &intent.bytes,
                witnesses: &[],
                stated_steps: &[],
            })
            .collect(),
        payers: Payers { fee: &compiled.payers.fee, rent: &compiled.payers.rent },
        priority_fee_lamports: compiled.priority_fee_lamports,
        valid_for_seconds: compiled.valid_for_seconds,
        flow: None,
        bunker_owner: None,
    };
    let scratch = SpecAddress(solana_signer::Signer::pubkey(&solana_keypair::Keypair::new()).to_bytes());
    let mut planner = Planner::new(&request, scratch).map_err(text)?.after_spend(&legs.withdrawals, &legs.deposits);
    let mut accounts = AccountMap::default();

    loop {
        match planner.next(&accounts).map_err(text)? {
            Step::Fetch(addresses) => {
                let fetched = chain.accounts(&addresses, Freshness::Live).await.map_err(text)?;
                accounts.insert_fetched(&addresses, fetched);
            }
            Step::Simulate(simulation) => {
                let result = chain.simulate(&simulation, &accounts).await.map_err(text)?;
                planner.simulated(result).map_err(text)?;
            }
            Step::Done(plan) => return Ok(Planned { plan: *plan, state: planner.projected_state().to_vec() }),
            Step::Call(_) | Step::Shield(_) => {
                return Err("the inner intent calls out, which the spike does not answer".to_owned())
            }
        }
    }
}

impl CheckCall {
    /// The plan's one intent as a `check_intent` call. `signer` signs the outer transaction; no other
    /// account of the call is a signer there, because the ring program signs for its position.
    pub fn from_plan(plan: &Plan, signer: &Address) -> Result<Self, String> {
        Self::with_instruction(plan, signer, CheckInstruction::CheckIntent).map(|(call, _)| call)
    }

    /// The plan's one intent as a `check_intent_message` call, which a private spend of a bunker
    /// owner makes, and the check's expiry.
    pub fn message_from_plan(plan: &Plan, signer: &Address) -> Result<(Self, u64), String> {
        Self::with_instruction(plan, signer, CheckInstruction::CheckIntentMessage)
    }

    fn with_instruction(plan: &Plan, signer: &Address, instruction: CheckInstruction) -> Result<(Self, u64), String> {
        let extra = match instruction {
            CheckInstruction::CheckIntent => &[][..],
            CheckInstruction::CheckIntentMessage | CheckInstruction::CheckIntentDigest => {
                plan.intents.first().map(|intent| intent.message_accounts.as_slice()).unwrap_or_default()
            }
        };
        let call = check_call::CheckCall::from_plan(plan, instruction, extra)?;

        if call.accounts.first().map(|meta| meta.address.0) != Some(signer.to_bytes()) {
            return Err("the plan's fee payer is not the signer".to_owned());
        }

        let accounts = call
            .accounts
            .iter()
            .map(|meta| AccountMeta {
                pubkey: Address::new_from_array(meta.address.0),
                is_writable: meta.role.writable(),
                is_signer: matches!(meta.role, AccountRole::ReadonlySigner | AccountRole::WritableSigner),
            })
            .collect();

        Ok((Self { data: call.data, accounts }, call.expires_at))
    }
}

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
