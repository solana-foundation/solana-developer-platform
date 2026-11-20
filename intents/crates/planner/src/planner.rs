//! The plan of one or more intents. Each intent is one segment of the transaction, planned in
//! order, so each segment's simulations run the earlier segments first. The last simulation is the
//! whole transaction, and its compute units set the budget.

use sdp_intents_engine::{Chain, Payers};
use sdp_intents_spec::Address;

use crate::accounts::Overlay;
use crate::flow_step::{FlowPart, FlowRender, FlowStep};
use sdp_intents_render::MessagePart;

use crate::plan::{plan_message, MessageHeader, PlannedIntent};
use crate::programs::{CLOCK_SYSVAR, CLOCK_UNIX_TIMESTAMP};
use crate::projection::{Projected, Projection};
use crate::segment::{Earlier, Segment, SegmentPlace, SegmentPlanner, SegmentStep};
use crate::{AccountMap, Budget, Instruction, IntentDocuments, Plan, PlanError, RequiredSignature, Simulation};

/// What `prepare` plans: one or more intents, and the payers and priority fee of the transaction.
#[derive(Clone, Debug)]
pub struct PlanRequest<'a> {
    pub intents: Vec<IntentDocuments<'a>>,
    pub payers: Payers<'a>,
    pub priority_fee_lamports: u64,
    /// How long after the planner reads the clock the transaction can still land.
    pub valid_for_seconds: u64,
    /// The flow that this plan's intents are consecutive steps of, from `flow.step`. A recovery is
    /// the plan's only intent.
    pub flow: Option<FlowStep<'a>>,
    /// The signer's book (`labels::book_labels`), whose labels each intent's message prints.
    pub labels: Option<Address>,
}
use crate::{FrozenTransaction, RemoteAnswer, RemoteCall, ShieldedCall, SimulationResult, Transaction};

/// The Clock sysvar's `unix_timestamp`.
fn clock_unix_seconds(data: &[u8]) -> Result<u64, PlanError> {
    let timestamp = data.get(CLOCK_UNIX_TIMESTAMP..).and_then(<[u8]>::first_chunk::<8>).ok_or(PlanError::BadClock)?;

    u64::try_from(i64::from_le_bytes(*timestamp)).map_err(|_| PlanError::BadClock)
}

/// The longest off-chain message that a Ledger signs: one packet less the message header.
const MAX_MESSAGE_LEN: usize = 1_212;

/// What the caller does next for the planner.
#[derive(Debug)]
pub enum Step {
    /// Fetch these accounts, such as with one `getMultipleAccounts`, then call `next` again.
    Fetch(Vec<Address>),
    /// Simulate this transaction and pass the result to `simulated`, then call `next` again.
    Simulate(Simulation),
    /// Call a remote recipe's endpoint and pass its answer to `called`, then call `next` again.
    Call(RemoteCall),
    /// Build and prove a shielded spend, and pass its unsigned transaction to `called` as a
    /// provider's transaction, then call `next` again.
    Shield(ShieldedCall),
    Done(Box<Plan>),
}

/// `prepare` with no IO. Each `next` returns the fetch or the simulation that the plan needs, and
/// the caller answers it.
pub struct Planner<'a> {
    segments: Vec<SegmentPlanner<'a>>,
    payers: Payers<'a>,
    priority_fee_lamports: u64,
    /// The genesis hash of the cluster that every implementation of the plan is for.
    cluster: Address,
    valid_for_seconds: u64,
    /// The Unix time after which no `verify_intent` of the plan runs, once the clock is read.
    expires_at: Option<u64>,
    flow: Option<FlowStep<'a>>,
    flow_part: Option<FlowPart>,
    /// The private inputs of each step of the plan, which decide the flow inputs that it binds.
    step_private: Vec<u64>,

    intents: Vec<PlannedIntent>,
    messages: Vec<MessagePart>,
    instructions: Vec<Instruction>,
    signatures: Vec<RequiredSignature>,
    after: AccountMap,
    last: Option<Measured>,
    frozen: Option<FrozenTransaction>,
    projection: Option<Projection>,
    projected: Vec<(Address, crate::Account)>,
    /// The accounts that each planned segment guards, in plan order.
    guarded: Vec<Vec<Address>>,
    /// The accounts that a later segment writes and an earlier one names readonly. The plan starts
    /// again once with them, so that the earlier segment guards them as `verify_intent` does.
    written_later: Vec<Address>,
    restart: Restart<'a>,
}

/// What `new` and its builders took, for a plan that starts again.
#[derive(Clone)]
struct Restart<'a> {
    request: PlanRequest<'a>,
    scratch: Address,
    funder: Option<Address>,
    spend: Option<(Vec<crate::ShieldedLeg>, Vec<crate::ShieldedLeg>)>,
    done: bool,
}

/// The simulation of the transaction up to the end of the last planned segment.
#[derive(Clone)]
struct Measured {
    fee: u64,
    units_consumed: u64,
    units_by_instruction: Vec<Option<u64>>,
    loaded_accounts_data_size: Option<u32>,
}

impl<'a> Planner<'a> {
    /// `scratch` is any address that holds no account, where a builder simulation writes its result.
    /// A fresh random address keeps others from creating an account there first.
    ///
    pub fn new(request: &PlanRequest<'a>, scratch: Address) -> Result<Self, PlanError> {
        let mut segments = request
            .intents
            .iter()
            .zip(0u8..)
            .map(|(documents, memory_id)| {
                let place = SegmentPlace { memory_id, scratch, labels: request.labels };

                SegmentPlanner::new(*documents, request.payers, request.priority_fee_lamports, place)
            })
            .collect::<Result<Vec<_>, _>>()?;

        let cluster = *segments.first().ok_or(PlanError::NoIntents)?.cluster();

        if segments.iter().any(|segment| *segment.cluster() != cluster) {
            return Err(PlanError::ClustersDiffer);
        }

        // The caller answers a shielded spend with one `built`, which no other answered intent can share.
        let answered = segments.iter().map(SegmentPlanner::is_answered).collect::<Result<Vec<_>, _>>()?;
        let shielded = segments.iter().map(SegmentPlanner::is_shielded).collect::<Result<Vec<_>, _>>()?;

        if shielded.contains(&true) && answered.iter().filter(|answered| **answered).count() > 1 {
            return Err(PlanError::ShieldedNotAlone);
        }

        let step_private = request
            .intents
            .iter()
            .map(|step| Ok(sdp_intents_spec::Implementation::parse(step.implementation)?.private_inputs()?))
            .collect::<Result<Vec<u64>, PlanError>>()?;

        if let Some(flow) = request.flow {
            for (((segment, step), private), offset) in
                segments.iter_mut().zip(&request.intents).zip(&step_private).zip(0u8..)
            {
                let position = flow.at(offset)?;
                position.check_binding(&sdp_intents_spec::Intent::parse(step.intent)?, request.payers)?;
                segment.flow = position.data(*private)?;
            }
        }

        Ok(Self {
            payers: request.payers,
            cluster,
            priority_fee_lamports: request.priority_fee_lamports,
            valid_for_seconds: request.valid_for_seconds,
            expires_at: None,
            flow: request.flow,
            flow_part: None,
            step_private,
            segments,
            intents: Vec::new(),
            messages: Vec::new(),
            instructions: Vec::new(),
            signatures: Vec::new(),
            after: AccountMap::default(),
            last: None,
            frozen: None,
            projection: None,
            projected: Vec::new(),
            guarded: Vec::new(),
            written_later: Vec::new(),
            restart: Restart { request: request.clone(), scratch, funder: None, spend: None, done: false },
        })
    }

    /// Starts the plan again, once, with the accounts that a later segment writes. The caller's
    /// fetched accounts stay valid, so it answers only the simulations and calls again.
    fn start_again(&mut self, written_later: Vec<Address>) -> Result<(), PlanError> {
        let restart = Restart { done: true, ..self.restart.clone() };
        let mut fresh = Planner::new(&restart.request, restart.scratch)?;
        fresh = match restart.funder {
            Some(funder) => fresh.with_funder(funder),
            None => fresh,
        };
        fresh = match &restart.spend {
            Some((withdrawals, deposits)) => fresh.after_spend(withdrawals, deposits),
            None => fresh,
        };
        fresh.segments.iter_mut().for_each(|segment| segment.written_later.clone_from(&written_later));
        fresh.written_later = written_later;
        fresh.restart = restart;
        *self = fresh;

        Ok(())
    }

    /// The accounts that `simulation`, the next segment's, writes, and that an earlier segment
    /// names readonly without guarding them, with the ones that the plan already knows.
    fn raised_by(&self, simulation: &Simulation) -> Vec<Address> {
        let fee_payer = *self.payers.fee;
        let later = simulation.transaction.instructions.get(self.instructions.len()..).unwrap_or_default();
        let writes: Vec<Address> = later
            .iter()
            .flat_map(|instruction| &instruction.accounts)
            .filter(|meta| meta.role.writable() && meta.address != fee_payer)
            .map(|meta| meta.address)
            .collect();

        self.intents
            .iter()
            .zip(&self.guarded)
            .flat_map(|(intent, guarded)| {
                let span = self.instructions.get(intent.span.clone()).unwrap_or_default();
                let writes = &writes;

                span.iter()
                    .flat_map(|instruction| &instruction.accounts)
                    .filter(move |meta| !guarded.contains(&meta.address) && writes.contains(&meta.address))
            })
            .map(|meta| meta.address)
            .fold(self.written_later.clone(), |mut raised, address| {
                if !raised.contains(&address) {
                    raised.push(address);
                }

                raised
            })
    }

    /// The account that pays a builder simulation's fee and scratch rent. It defaults to the fee
    /// payer.
    pub fn with_funder(mut self, funder: Address) -> Self {
        self.segments.iter_mut().for_each(|segment| segment.funder = funder);
        self.restart.funder = Some(funder);
        self
    }

    /// Plans the intents to run after a spend in one program instruction, as a ring program runs
    /// them. Every simulation starts from the state that the spend's public legs leave: its
    /// withdrawals and its deposits.
    pub fn after_spend(mut self, withdrawals: &[crate::ShieldedLeg], deposits: &[crate::ShieldedLeg]) -> Self {
        self.projection = Some(Projection::new(withdrawals, deposits));
        self.restart.spend = Some((withdrawals.to_vec(), deposits.to_vec()));
        self
    }

    /// The state that the spend of `after_spend` leaves, once the planner has read what it needs.
    /// A caller simulates the plan from it, such as to quote what an intent returns.
    pub fn projected_state(&self) -> &[(Address, crate::Account)] {
        &self.projected
    }

    pub fn next<C: Chain>(&mut self, chain: &C) -> Result<Step, PlanError> {
        // Every `verify_intent` of the plan names one expiry, so the clock is read once, before any
        // segment plans.
        if self.expires_at.is_none() {
            let Some(clock) = chain.account(&CLOCK_SYSVAR) else {
                return Ok(Step::Fetch(vec![CLOCK_SYSVAR]));
            };
            let expires_at =
                clock_unix_seconds(clock.data)?.checked_add(self.valid_for_seconds).ok_or(PlanError::BadClock)?;
            self.expires_at = Some(expires_at);
            self.segments.iter_mut().for_each(|segment| segment.expires_at = expires_at);
        }

        if let (Some(flow), None) = (self.flow, &self.flow_part) {
            match flow.render(self.payers, chain, &self.step_private)? {
                FlowRender::Missing(addresses) => return Ok(Step::Fetch(addresses)),
                FlowRender::Rendered(part) => self.flow_part = Some(part),
            }
        }

        if let Some(projection) = self.projection.as_mut() {
            match projection.resolve(chain)? {
                Projected::Missing(addresses) => return Ok(Step::Fetch(addresses)),
                Projected::Ready(state) => {
                    let (addresses, accounts): (Vec<_>, Vec<_>) =
                        state.iter().map(|(address, account)| (*address, Some(account.clone()))).unzip();
                    self.after.insert_fetched(&addresses, accounts);
                    self.projected = state.to_vec();
                    self.projection = None;
                }
            }
        }

        loop {
            let Some(segment) = self.segments.get_mut(self.intents.len()) else {
                return self.finish().map(|plan| Step::Done(Box::new(plan)));
            };

            let overlay = Overlay { after: &self.after, base: chain };
            let fee = self.last.as_ref().map_or(0, |last| last.fee);
            let earlier = Earlier { instructions: &self.instructions, fee, chain: &overlay, state: &self.projected };

            match segment.next(&earlier)? {
                SegmentStep::Fetch(addresses) => return Ok(Step::Fetch(addresses)),
                SegmentStep::Simulate(simulation) => {
                    let raised = self.raised_by(&simulation);

                    if raised.len() > self.written_later.len() && !self.restart.done {
                        self.start_again(raised)?;

                        return self.next(chain);
                    }

                    return Ok(Step::Simulate(simulation));
                }
                SegmentStep::Call(call) => return Ok(Step::Call(call)),
                SegmentStep::Shield(call) => return Ok(Step::Shield(call)),
                SegmentStep::Planned(segment) => self.add(*segment),
            }
        }
    }

    /// Reads the answer of the remote endpoint that `next` asked for.
    pub fn called(&mut self, answer: RemoteAnswer) -> Result<(), PlanError> {
        self.segments.get_mut(self.intents.len()).ok_or(PlanError::OutOfOrder)?.called(answer)
    }

    /// Reads the result of the simulation that `next` asked for.
    pub fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        self.segments.get_mut(self.intents.len()).ok_or(PlanError::OutOfOrder)?.simulated(result)
    }

    /// Appends the segment's instructions, and keeps the state after it for the next segment.
    fn add(&mut self, segment: Segment) {
        let onchain = segment.onchain;
        let verify = onchain.verify.map(|verify| {
            self.instructions.push(verify);
            self.instructions.len().saturating_sub(1)
        });
        self.instructions.extend(onchain.snapshots);
        let start = self.instructions.len();
        self.instructions.extend(segment.built);
        let end = self.instructions.len();
        self.instructions.extend(onchain.checks);

        let new_signatures: Vec<_> = segment
            .signatures
            .into_iter()
            .filter(|signature| !self.signatures.iter().any(|known| known.address == signature.address))
            .collect();
        self.signatures.extend(new_signatures);

        self.guarded.push(segment.observed.clone());
        self.after.insert_fetched(&segment.observed, segment.after);
        self.last = Some(Measured {
            fee: segment.fee,
            units_consumed: segment.units_consumed,
            units_by_instruction: segment.units_by_instruction,
            loaded_accounts_data_size: segment.loaded_accounts_data_size,
        });
        self.frozen = self.frozen.take().or(segment.frozen);
        self.messages.push(segment.message);
        self.intents.push(PlannedIntent { verify, span: start..end, ..segment.intent });
    }

    /// The last simulation ran the whole transaction, so it measures the budget. A provider's
    /// transaction keeps its own budget and priority fee, and is the whole plan.
    fn finish(&mut self) -> Result<Plan, PlanError> {
        let last = self.last.take().ok_or(PlanError::OutOfOrder)?;
        let frozen = self.frozen.take();

        if frozen.is_some() && self.intents.len() > 1 {
            return Err(PlanError::RemoteTransaction(
                "a provider's transaction is the whole plan, with no other intent",
            ));
        }

        let transaction = match &frozen {
            Some(frozen) => frozen.transaction.clone(),
            None => Transaction {
                fee_payer: *self.payers.fee,
                instructions: core::mem::take(&mut self.instructions),
                budget: Budget::measured(
                    last.units_consumed,
                    last.loaded_accounts_data_size,
                    self.intents.iter().any(|intent| intent.builder.is_some()),
                ),
                priority_fee_lamports: self.priority_fee_lamports,
            },
        };

        let messages = core::mem::take(&mut self.messages);
        let header = MessageHeader {
            cluster: Some(&self.cluster),
            // Only a `verify_intent` enforces the expiry, so a plan without one states none.
            expires_at: match self.intents.iter().any(|intent| intent.verify.is_some()) {
                true => Some(self.expires_at.ok_or(PlanError::OutOfOrder)?),
                false => None,
            },
            payers: self.payers,
            priority_fee_lamports: transaction.priority_fee_lamports,
            flow: self.flow_part.as_ref(),
        };
        let message = plan_message(&header, &messages);

        if message.len() > MAX_MESSAGE_LEN {
            return Err(PlanError::MessageTooLong { used: message.len(), max: MAX_MESSAGE_LEN });
        }

        Ok(Plan {
            message,
            intents: core::mem::take(&mut self.intents),
            transaction,
            signatures: core::mem::take(&mut self.signatures),
            units_consumed: last.units_consumed,
            units_by_instruction: last.units_by_instruction,
            frozen,
            flow_intent: self.flow.map(|flow| flow.intent.to_vec()),
        })
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM;
    use sdp_intents_spec::AccountRole;

    use super::*;
    use crate::test_support::*;
    use crate::{Account, AccountMap, AccountMeta, PlanRequest, SignerRole};

    const FEE_PAYER: &str = "5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG";
    const FROM: &str = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const TO: &str = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const ASSOCIATED_TOKEN: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
    const TOKEN_2022_PROGRAM: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    const ATA_RENT: u64 = 2_039_280;
    const SOL: u64 = 1_000_000_000;

    fn mint(owner: &str) -> Account {
        Account { owner: account(owner), lamports: 1_461_600, data: [&[0; 44][..], &[6], &[0; 37]].concat() }
    }

    fn usdc(owner: &str, amount: u64) -> Account {
        Account {
            owner: account(TOKEN_PROGRAM),
            lamports: ATA_RENT,
            data: token_account(account(USDC), account(owner), amount),
        }
    }

    fn wallet(lamports: u64) -> Account {
        Account { owner: Address::default(), lamports, data: Vec::new() }
    }

    fn fetch(
        planner: &mut Planner<'_>,
        accounts: &mut AccountMap,
        answer: impl Fn(&Address) -> Option<Account>,
    ) -> Step {
        let Ok(Step::Fetch(addresses)) = planner.next(accounts) else { panic!("the planner does not fetch") };
        let fetched = addresses.iter().map(&answer).collect();
        accounts.insert_fetched(&addresses, fetched);

        planner.next(accounts).unwrap()
    }

    fn simulation(step: Step) -> Simulation {
        let Step::Simulate(simulation) = step else { panic!("the step is not a simulation") };

        simulation
    }

    /// The accounts of the SPL transfer by address: the fee payer's wallet, the source ATA with
    /// 500 USDC, `destination` as the receiver's ATA, and a mint for each other account.
    fn spl_accounts(destination: Option<Account>) -> impl Fn(&Address) -> Option<Account> {
        let ata = |owner: &str| {
            sdp_intents_engine::associated_token_account(&account(owner), &account(USDC), &account(TOKEN_PROGRAM))
        };
        let (source, receiver) = (ata(FROM), ata(TO));

        move |address| match Some(*address) {
            known if known == Some(account(FEE_PAYER)) => Some(wallet(SOL)),
            known if known == source => Some(usdc(FROM, 500_000_000)),
            known if known == receiver => destination.clone(),
            _ => Some(mint(TOKEN_PROGRAM)),
        }
    }

    /// The SPL transfer up to its final simulation, after one fetch. The observed accounts are the
    /// fee payer, the destination ATA, and the source ATA, in that order.
    fn spl_final_simulation(planner: &mut Planner<'_>, accounts: &mut AccountMap) -> Simulation {
        simulation(fetch(planner, accounts, spl_accounts(None)))
    }

    fn spl_result(source_after: u64, fee_payer_after: u64) -> SimulationResult {
        SimulationResult {
            accounts: vec![Some(wallet(fee_payer_after)), Some(usdc(TO, 100_000_000)), Some(usdc(FROM, source_after))],
            units_consumed: Some(30_000),
            ..SimulationResult::default()
        }
    }

    #[test]
    fn plans_a_static_transfer() {
        let documents = Compiled::spl_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        let mut accounts = chain();

        let final_run = spl_final_simulation(&mut planner, &mut accounts);
        assert_eq!(final_run.observe.len(), 3);

        planner.simulated(spl_result(400_000_000, SOL - 15_000 - ATA_RENT)).unwrap();
        let Ok(Step::Done(plan)) = planner.next(&accounts) else { panic!("the plan is done") };

        assert_eq!(
            plan.message,
            format!(
                "transfer 100 of {USDC} from {FROM} to {TO} || intents on mainnet | paid by {FEE_PAYER} | priority fee 0.000005 SOL || solana.org/splToken.transfer@1.0.0 | not checked onchain, only simulated | rent up to 0.00203928 SOL"
            )
        );
        assert_eq!(plan.intents[0].display, format!("Send 100 {USDC} to 9WzD…AWWM"));
        assert_eq!(plan.transaction.budget.compute_unit_limit, 36_000);
        assert_eq!(plan.transaction.priority_fee_lamports, 5_000);
        assert_eq!(
            plan.signatures.iter().map(|signature| signature.role.clone()).collect::<Vec<_>>(),
            [SignerRole::FeePayer, SignerRole::Input("from".into())]
        );
    }

    /// The idempotent create names the rent payer and creates nothing, because the receiver's ATA
    /// exists.
    #[test]
    fn plans_a_transfer_to_an_existing_token_account() {
        let documents = Compiled::spl_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        let mut accounts = chain();

        simulation(fetch(&mut planner, &mut accounts, spl_accounts(Some(usdc(TO, 0)))));

        planner.simulated(spl_result(400_000_000, SOL - 15_000)).unwrap();

        assert!(matches!(planner.next(&accounts), Ok(Step::Done(_))));
    }

    /// The rent payer pays only the fee, so another signer funded the new token account.
    #[test]
    fn rent_that_another_signer_pays_is_not_the_rent_payers() {
        let documents = Compiled::spl_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        let mut accounts = chain();
        spl_final_simulation(&mut planner, &mut accounts);

        planner.simulated(spl_result(400_000_000, SOL - 15_000)).unwrap();
        let Ok(Step::Done(plan)) = planner.next(&accounts) else { panic!("the plan is done") };

        assert!(plan.message.ends_with(" | not checked onchain, only simulated"), "{}", plan.message);
    }

    #[test]
    fn a_broken_guarantee_fails_the_plan() {
        let documents = Compiled::spl_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        spl_final_simulation(&mut planner, &mut chain());

        let failed = planner.simulated(spl_result(300_000_000, SOL - 15_000 - ATA_RENT));

        assert_eq!(failed, Err(PlanError::CheckFailed(format!("{FROM} sends at most 100 of {USDC}"))));
    }

    #[test]
    fn a_fee_payer_that_loses_more_than_the_fee_and_the_rent_fails_the_plan() {
        let documents = Compiled::spl_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        spl_final_simulation(&mut planner, &mut chain());

        let failed = planner.simulated(spl_result(400_000_000, SOL / 2));

        assert!(
            failed.is_err_and(|error| matches!(error, PlanError::CheckFailed(check) if check.contains("fee payer")))
        );
    }

    /// The segment snapshots the sender's token account and asserts the outflow around the two
    /// built instructions, in its one simulation. Rule 3 adds three assertions on its authorities,
    /// the implementation's inflow adds one on the recipient's new token account, and the signing
    /// fee payer adds its frame.
    #[test]
    fn assertions_guard_the_segment() {
        let documents = Compiled::compile(
            include_str!("../../../definitions/solana.org/implementations/splToken/transfer.json"),
            &include_str!("../../../fixtures/intents/spl-token-transfer.json").replace(r#""assertions": false, "#, ""),
        );
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        let mut accounts = chain();

        let guarded = spl_final_simulation(&mut planner, &mut accounts);
        let programs: Vec<_> = guarded.transaction.instructions.iter().map(|instruction| instruction.program).collect();
        assert_eq!(
            programs,
            [
                LIGHTHOUSE_PROGRAM,
                account(ASSOCIATED_TOKEN),
                account(TOKEN_PROGRAM),
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM,
                LIGHTHOUSE_PROGRAM
            ]
        );

        planner.simulated(spl_result(400_000_000, SOL - 15_000 - ATA_RENT)).unwrap();
        let Ok(Step::Done(plan)) = planner.next(&accounts) else { panic!("the plan is done") };

        assert_eq!(plan.intents[0].span, 1..3);
        assert_eq!(plan.transaction.instructions.len(), 10);
        assert!(plan.message.ends_with(" | checked onchain: guarantees | rent up to 0.00203928 SOL"));
    }

    fn builder_planner(documents: &Compiled) -> (Planner<'_>, AccountMap) {
        let mut planner = Planner::new(&request(&[documents], 5_000), SCRATCH).unwrap();
        let mut accounts = chain();
        let step = fetch(&mut planner, &mut accounts, |_| Some(mint(TOKEN_2022_PROGRAM)));
        assert!(matches!(step, Step::Simulate(_)));

        (planner, accounts)
    }

    #[test]
    fn refuses_a_shielded_intent_beside_another_answered_intent() {
        let shielded = Compiled::privacy_transfer();
        let static_transfer = Compiled::system_transfer(SYSTEM_TRANSFER);

        assert!(Planner::new(&request(&[&shielded, &static_transfer], 0), SCRATCH).is_ok());
        assert_eq!(
            Planner::new(&request(&[&shielded, &shielded], 0), SCRATCH).err(),
            Some(PlanError::ShieldedNotAlone)
        );
    }

    #[test]
    fn a_builder_simulation_creates_scratch_first() {
        let documents = Compiled::token_2022_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();
        let simulation = simulation(fetch(&mut planner, &mut chain(), |_| Some(mint(TOKEN_2022_PROGRAM))));
        let [create, call] = simulation.transaction.instructions.as_slice() else { panic!("two instructions") };

        assert_eq!(simulation.transaction.fee_payer, account(FEE_PAYER));
        assert_eq!(simulation.transaction.budget, Budget::MAXIMUM);
        assert_eq!(simulation.observe, [SCRATCH]);
        assert_eq!(create.accounts.get(1), Some(&AccountMeta { address: SCRATCH, role: AccountRole::WritableSigner }));
        assert_eq!(create.data.get(20..), Some(&BUILDER.0[..]));
        assert_eq!(call.program, BUILDER);
        assert_eq!(call.accounts.last(), Some(&AccountMeta { address: SCRATCH, role: AccountRole::Writable }));
    }

    #[test]
    fn more_accounts_run_another_round_and_the_placeholder_becomes_the_rent_payer() {
        let documents = Compiled::token_2022_transfer();
        let (mut planner, mut accounts) = builder_planner(&documents);
        let hook = Address([8; 32]);

        planner.simulated(more_accounts(&[hook])).unwrap();
        let second = simulation(planner.next(&accounts).unwrap());
        let call = second.transaction.instructions.get(1).unwrap();
        assert_eq!(call.accounts.get(5), Some(&AccountMeta { address: hook, role: AccountRole::Readonly }));

        planner.simulated(ready_with_rent_payer()).unwrap();
        let final_run = simulation(fetch(&mut planner, &mut accounts, |_| Some(wallet(SOL))));
        let transfer = final_run.transaction.instructions.first().unwrap();

        assert_eq!(transfer.accounts.first().map(|meta| meta.address), Some(account(FROM)));
    }

    #[test]
    fn a_refusal_and_a_failed_simulation_end_the_plan() {
        let documents = Compiled::token_2022_transfer();
        let (mut planner, _) = builder_planner(&documents);
        let refusal = planner.simulated(refused("nonTransferable", "the mint is non-transferable"));

        assert_eq!(
            refusal,
            Err(PlanError::Refused { code: "nonTransferable".into(), message: "the mint is non-transferable".into() })
        );

        let (mut planner, _) = builder_planner(&documents);
        let failed = SimulationResult { error: Some("InsufficientFunds".into()), ..SimulationResult::default() };

        assert!(planner.simulated(failed).is_err_and(|error| matches!(error, PlanError::Simulation { .. })));
    }

    #[test]
    fn a_builder_gets_four_rounds() {
        let documents = Compiled::token_2022_transfer();
        let (mut planner, accounts) = builder_planner(&documents);

        for round in 1u8..4 {
            planner.simulated(more_accounts(&[Address([round; 32])])).unwrap();
            simulation(planner.next(&accounts).unwrap());
        }

        planner.simulated(more_accounts(&[Address([9; 32])])).unwrap();

        assert!(planner.next(&accounts).is_err_and(|error| error == PlanError::TooManyRounds));
    }

    /// One message names one cluster, so a plan cannot hold implementations of two.
    #[test]
    fn refuses_implementations_of_two_clusters() {
        let mainnet = Compiled::spl_transfer();
        let devnet = Compiled::compile(
            &include_str!("../../../definitions/solana.org/implementations/splToken/transfer.json")
                .replace("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "devnet"),
            include_str!("../../../fixtures/intents/spl-token-transfer.json"),
        );

        assert!(matches!(Planner::new(&request(&[&mainnet, &devnet], 0), SCRATCH), Err(PlanError::ClustersDiffer)));
    }

    #[test]
    fn steps_run_in_order() {
        let documents = Compiled::token_2022_transfer();
        let mut planner = Planner::new(&request(&[&documents], 5_000), SCRATCH).unwrap();

        assert_eq!(planner.simulated(SimulationResult::default()), Err(PlanError::OutOfOrder));

        let (mut planner, accounts) = builder_planner(&documents);

        assert!(planner.next(&accounts).is_err_and(|error| error == PlanError::OutOfOrder));
    }

    /// Answers each fetch with `answer` until the planner asks for something else.
    fn answer_fetches(
        planner: &mut Planner<'_>,
        accounts: &mut AccountMap,
        answer: impl Fn(&Address) -> Option<Account>,
    ) -> Step {
        loop {
            match planner.next(accounts).unwrap() {
                Step::Fetch(addresses) => accounts.insert_fetched(&addresses, addresses.iter().map(&answer).collect()),
                step @ (Step::Simulate(_) | Step::Call(_) | Step::Shield(_) | Step::Done(_)) => return step,
            }
        }
    }

    /// The fee payer, the sender, and the receiver after a System transfer, in the order that the
    /// simulation observes them.
    fn transfer_result(fee_payer: u64, from: u64, to: u64) -> SimulationResult {
        SimulationResult {
            accounts: vec![Some(wallet(fee_payer)), Some(wallet(from)), Some(wallet(to))],
            units_consumed: Some(300),
            ..SimulationResult::default()
        }
    }

    const QUARTER: u64 = SOL / 4;
    const TRANSFER_FEE: u64 = 10_000;

    /// Two transfers of a quarter SOL each, planned up to the simulation of the second segment.
    fn second_segment(planner: &mut Planner<'_>, accounts: &mut AccountMap) -> Simulation {
        let first = simulation(answer_fetches(planner, accounts, |_| Some(wallet(10 * SOL))));
        assert_eq!(first.transaction.instructions.len(), 1);
        assert_eq!(first.observe, [account(FEE_PAYER), account(FROM), account(TO)]);

        planner.simulated(transfer_result(10 * SOL - TRANSFER_FEE, 10 * SOL - QUARTER, 10 * SOL + QUARTER)).unwrap();
        let second = simulation(planner.next(accounts).unwrap());
        assert_eq!(second.transaction.instructions.first(), first.transaction.instructions.first());

        second
    }

    #[test]
    fn a_later_intent_runs_after_the_earlier_ones() {
        let documents = Compiled::system_transfer(SYSTEM_TRANSFER);
        let mut planner = Planner::new(&request(&[&documents, &documents], 0), SCRATCH).unwrap();
        let mut accounts = chain();

        assert_eq!(second_segment(&mut planner, &mut accounts).transaction.instructions.len(), 2);

        let after = transfer_result(10 * SOL - TRANSFER_FEE, 10 * SOL - 2 * QUARTER, 10 * SOL + 2 * QUARTER);
        planner.simulated(after).unwrap();
        let Ok(Step::Done(plan)) = planner.next(&accounts) else { panic!("the plan is done") };

        assert_eq!(plan.intents.iter().map(|intent| intent.span.clone()).collect::<Vec<_>>(), [0..1, 1..2]);
        assert_eq!(plan.transaction.instructions.len(), 2);
        assert_eq!(plan.signatures.len(), 2);
    }

    /// The second segment's checks start from the state after the first, so each segment answers
    /// only for what it moves.
    #[test]
    fn each_segment_answers_for_its_own_changes() {
        let documents = Compiled::system_transfer(SYSTEM_TRANSFER);
        let mut planner = Planner::new(&request(&[&documents, &documents], 0), SCRATCH).unwrap();
        second_segment(&mut planner, &mut chain());

        let after = transfer_result(10 * SOL - TRANSFER_FEE, 10 * SOL - 3 * QUARTER, 10 * SOL + 3 * QUARTER);

        assert!(planner.simulated(after).is_err_and(|error| matches!(error, PlanError::CheckFailed(_))));
    }

    #[test]
    fn one_message_holds_every_intent() {
        let documents = Compiled::system_transfer(SYSTEM_TRANSFER);
        let mut planner = Planner::new(&request(&[&documents, &documents], 0), SCRATCH).unwrap();
        let mut accounts = chain();
        second_segment(&mut planner, &mut accounts);

        let after = transfer_result(10 * SOL - TRANSFER_FEE, 10 * SOL - 2 * QUARTER, 10 * SOL + 2 * QUARTER);
        planner.simulated(after).unwrap();
        let Ok(Step::Done(plan)) = planner.next(&accounts) else { panic!("the plan is done") };
        let transfer = format!("transfer 0.25 SOL from {FROM} to {TO}");

        let header = format!("intents on mainnet | paid by {FEE_PAYER}");
        let details = "solana.org/system.token.transfer@1.0.0 | not checked onchain, only simulated";

        assert!(plan.message.starts_with(&format!("1: {transfer} || 2: {transfer} || {header} || 1: {details}")));
        assert!(plan.message.contains(&format!(" || 2: {details}")));
        assert_eq!(plan.message.matches(" || ").count(), 4);
    }

    #[test]
    fn a_plan_holds_an_intent() {
        let documents = Compiled::spl_transfer();
        let request = PlanRequest { intents: Vec::new(), ..request(&[&documents], 0) };

        assert!(Planner::new(&request, SCRATCH).is_err_and(|error| error == PlanError::NoIntents));
    }
}
