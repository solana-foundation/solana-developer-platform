//! A plan's one intent as the registry's `check_intent` or `check_intent_message` call, for a
//! program that runs the intent's instructions by CPI (`DESIGN.md`, 4.7). The plan's
//! `verify_intent` already holds every argument, so the call is that instruction's data and
//! accounts, with the segment's instructions passed as data
//! (`sdp_intents_spec::builder::IndexedInstructions`). `sdp_intents_spec::verify_args` reads the
//! arguments.
//!
//! `check_intent` takes no flow context, so a step of a flow has no call. [`CheckablePlan`] refuses
//! one before any text reaches a signer, because the registry would refuse the call after.

use sdp_intents_planner::{AccountMeta, IndexedInstructionsWriter, Instruction, Plan, PlannedLabels};
use sdp_intents_registry_client::instruction_discriminator;
use sdp_intents_spec::verify_args::VerifyArgsView;
use sdp_intents_spec::{AccountRole, Address};

use crate::bunker::{meta, vec_bytes};
use crate::text;

/// `verify_intent`'s instructions sysvar, fee payer, rent payer, two indexes, and two versions.
const VERIFY_FIXED_ACCOUNTS: usize = 7;

/// A plan of one intent that is not a step of a flow, with its `verify_intent` and arguments.
pub struct CheckablePlan<'p> {
    plan: &'p Plan,
    intent: &'p sdp_intents_planner::PlannedIntent,
    position: usize,
    arguments: VerifyArgsView<'p>,
}

impl<'p> CheckablePlan<'p> {
    pub fn new(plan: &'p Plan) -> Result<Self, String> {
        let [intent] = plan.intents.as_slice() else { return Err("the plan holds one intent".to_owned()) };
        let position = intent.verify.ok_or("the intent keeps no verify_intent")?;
        let verify = plan.transaction.instructions.get(position).ok_or("no verify_intent")?;
        let arguments = VerifyArgsView::parse(&verify.data).map_err(text)?;

        if arguments.is_flow_step() {
            return Err("a step of a flow has no check call, because check_intent takes no flow context".to_owned());
        }

        Ok(Self { plan, intent, position, arguments })
    }
}

/// The registry instruction that checks the intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckInstruction {
    CheckIntent,
    /// `check_intent`, then the intent's part of the message as the return data.
    CheckIntentMessage,
    /// `check_intent`, then the SHA-256 of the intent's part of the message as the return data.
    CheckIntentDigest,
}

impl CheckInstruction {
    fn name(self) -> &'static str {
        match self {
            Self::CheckIntent => "check_intent",
            Self::CheckIntentMessage => "check_intent_message",
            Self::CheckIntentDigest => "check_intent_digest",
        }
    }
}

/// The call's data and accounts. The fee payer is the only signer, and `extra` ends the accounts,
/// such as the mints and the organization that `check_intent_message` renders.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckCall {
    pub data: Vec<u8>,
    pub accounts: Vec<AccountMeta>,
    pub expires_at: u64,
    pub rent_cap_lamports: u64,
}

impl CheckCall {
    pub fn from_plan(plan: &Plan, instruction: CheckInstruction, extra: &[Address]) -> Result<Self, String> {
        let CheckablePlan { plan, intent, position, arguments } = CheckablePlan::new(plan)?;
        let instructions = &plan.transaction.instructions;
        let verify = instructions.get(position).ok_or("no verify_intent")?;

        let fixed = verify.accounts.get(1..VERIFY_FIXED_ACCOUNTS).ok_or("verify_intent has too few accounts")?;
        let tail = verify.accounts.get(VERIFY_FIXED_ACCOUNTS..).ok_or("verify_intent has too few accounts")?;
        let witnesses = arguments.witness_accounts().map_err(text)?;
        let witness_start = tail.len().checked_sub(witnesses).ok_or("the witnesses are wrong")?;
        let (tail, witness_accounts) = tail.split_at(witness_start);
        let guarded = usize::from(arguments.layout.guarded());
        let chain_len = tail.len().checked_sub(guarded).ok_or("the guarded count is wrong")?;
        let built = built_span(&arguments, position)?;
        let segment = instructions.get(built).ok_or("the segment is past the transaction")?;

        let addresses = tail.iter().map(|meta| meta.address).collect();
        let indexed = IndexedInstructionsWriter::new(addresses, segment.iter()).map_err(text)?;

        let data = [
            &instruction_discriminator(instruction.name())[..],
            &vec_bytes(arguments.intent)?,
            &vec_bytes(arguments.outputs)?,
            &vec_bytes(arguments.bumps)?,
            &vec_bytes(arguments.builder_bumps)?,
            &arguments.layout.without_lighthouse(),
            &[u8::try_from(chain_len).map_err(text)?],
            &vec_bytes(&indexed.bytes)?,
            &vec_bytes(arguments.nested)?,
            &option_bytes(intent.labels.as_ref().map(|labels| PlannedLabels::check_argument(Some(labels))))?,
        ]
        .concat();

        let fee_payer = plan.transaction.fee_payer;
        let named = fixed.iter().map(|meta| meta.address).chain(indexed.addresses.iter().copied());
        let named: Vec<Address> = named.collect();
        let extra = extra.iter().filter(|address| !named.contains(address)).copied().collect::<Vec<_>>();
        let accounts = named
            .into_iter()
            .map(|address| {
                let writable = role_in(segment, &address).writable() || address == fee_payer;
                let role = match (writable, address == fee_payer) {
                    (_, true) => AccountRole::WritableSigner,
                    (true, false) => AccountRole::Writable,
                    (false, false) => AccountRole::Readonly,
                };

                meta(address, role)
            })
            .chain(extra.into_iter().map(|address| meta(address, AccountRole::Readonly)))
            .chain(witness_accounts.iter().map(|witness| meta(witness.address, AccountRole::Readonly)))
            .collect::<Vec<_>>();

        if accounts.first().map(|meta| meta.address) != Some(fee_payer) {
            return Err("the plan's fee payer is not the check's".to_owned());
        }

        Ok(Self {
            data,
            accounts,
            expires_at: arguments.layout.expires_at(),
            rent_cap_lamports: arguments.layout.rent_cap_lamports(),
        })
    }
}

/// A borsh `Option<Vec<u8>>`: `0`, or `1` and the vector.
fn option_bytes(bytes: Option<Vec<u8>>) -> Result<Vec<u8>, String> {
    match bytes {
        None => Ok(vec![0]),
        Some(bytes) => Ok([vec![1], vec_bytes(&bytes)?].concat()),
    }
}

/// The built instructions, after the snapshots that follow `verify_intent` at `position`.
/// Lighthouse refuses to run under CPI, so the call leaves the snapshots and the assertions out,
/// and `check_intent_after` checks the postconditions in their place.
fn built_span(arguments: &VerifyArgsView<'_>, position: usize) -> Result<core::ops::Range<usize>, String> {
    let (snapshots, built) = (usize::from(arguments.layout.snapshots()), usize::from(arguments.layout.built()));
    let first = position.checked_add(1).and_then(|first| first.checked_add(snapshots)).ok_or("overflow")?;

    Ok(first..first.checked_add(built).ok_or("overflow")?)
}

/// The union of the roles that the instructions of the segment give `address`.
fn role_in(segment: &[Instruction], address: &Address) -> AccountRole {
    let named = segment.iter().flat_map(|instruction| &instruction.accounts).filter(|meta| meta.address == *address);

    named.map(|meta| meta.role).fold(AccountRole::Readonly, AccountRole::union)
}
