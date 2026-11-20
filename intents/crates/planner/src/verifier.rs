//! Verifies a transaction offchain, as a signer does before it signs. It renders the plan message
//! from what the transaction proves, finds each intent's segment, and lists every instruction that no
//! segment holds. A signer compares the message with the one it signs, and shows each listed
//! instruction as it is.
//!
//! It reads each segment from its `verify_intent`: the intent, the outputs, the payers, the rent
//! cap, and the counts. `verify_intent` refuses values that differ from what it derives, so a
//! transaction that lands holds what the verifier read. It reads the documents from the registry's
//! version accounts, never from the service. Like the planner, it does no IO: each call returns the
//! accounts that it needs next, or the result.

use core::ops::Range;

use sdp_intents_engine::{blank_private_inputs, Chain, Payers, Recipe, Resolution};
use sdp_intents_spec::builder::StepIntent;
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Implementation, Intent, Interface, RecipeKind};

use crate::flow_step::{FlowPart, FlowRender, FlowStep};
use crate::json::base58;
use crate::labels::book_names;
use crate::plan::{message_part, plan_message, MessageHeader};
use crate::registry::{verify_intent_discriminator, version_address, REGISTRY_PROGRAM, VERSION_HEADER_LEN};
use crate::shielded::{self, ShieldedSpend};
use crate::stated::{stated_message, StatedMessage};
use crate::witness::{decode_witnesses, DecodedWitness};
use crate::{Instruction, PlanError, Transaction};
use sdp_intents_render::{Column, MessagePart, Name, Values};

/// A version account holds the 8-byte discriminator, the version, and the publish slot, then the
/// document.
/// `verify_intent` names the fee payer, the rent payer, the two indexes, then the interface version
/// and the implementation version, after the sysvar.
const FEE_PAYER: usize = 1;
const RENT_PAYER: usize = 2;
const INTERFACE_VERSION: usize = 5;
const IMPLEMENTATION_VERSION: usize = 6;

/// What the verifier needs next.
#[derive(Debug)]
pub enum VerifyStep {
    /// Fetch these accounts, then call [`verify_transaction`] again.
    Fetch(Vec<Address>),
    Done(Box<VerifiedTransaction>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedTransaction {
    /// The plan message as the transaction proves it: the payers, the priority fee, and each intent
    /// that has a `verify_intent`. An intent with no `verify_intent` is not in it, so a plan with one
    /// has a message that differs.
    pub message: String,
    pub intents: Vec<VerifiedIntent>,
    /// The positions of the instructions that no segment holds, other than ComputeBudget
    /// instructions.
    pub unverified: Vec<usize>,
}

/// Where one intent's segment is in the transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedIntent {
    pub verify: usize,
    /// The instructions that the implementation built.
    pub built: Range<usize>,
    /// `verify_intent` and every instruction after it that the segment holds.
    pub segment: Range<usize>,
    /// For a shielded recipe, the spend that the intent requires. `verify_intent` limits the built
    /// instructions to the pool, and the notes inside them are hidden, so only a signer that knows
    /// their plaintext can check them against this.
    pub spend: Option<ShieldedSpend>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VerifyError {
    Plan(PlanError),
    /// The `verify_intent` at this position has data or accounts that do not decode.
    BadVerifyIntent(usize),
    /// The segment of the `verify_intent` at this position ends past the transaction, or holds
    /// another `verify_intent`.
    BadSegment(usize),
    /// The `verify_intent` at this position states a bump that is not the canonical bump of a
    /// program address of its implementation.
    NonCanonicalBump(usize),
    /// A `verify_intent` names another fee payer than the transaction's.
    WrongFeePayer(usize),
    /// The `verify_intent` instructions name different rent payers.
    PayersDiffer,
    /// The `verify_intent` instructions name different expiries.
    ExpiriesDiffer,
    /// The `verify_intent` instructions name different flows, or steps that are not consecutive.
    FlowsDiffer,
    /// The `verify_intent` at this position holds a private intent with its private inputs
    /// blanked, and the caller knows no intent that blanks to it, so the message cannot be read.
    PrivateIntentUnknown(usize),
    /// The flow's intent goes onchain with the inputs that the step does not show blanked, and the
    /// caller knows no flow intent that blanks to it.
    FlowIntentUnknown(usize),
    /// The account is not the registry's version account of the document that the intent names.
    NotAVersion(Address),
}

impl From<PlanError> for VerifyError {
    fn from(error: PlanError) -> Self {
        Self::Plan(error)
    }
}

impl core::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Plan(error) => write!(f, "{error}"),
            Self::BadVerifyIntent(position) => write!(f, "the verify_intent at {position} does not decode"),
            Self::BadSegment(position) => write!(f, "the segment of the verify_intent at {position} is not whole"),
            Self::NonCanonicalBump(position) => {
                write!(f, "the verify_intent at {position} states a bump that is not canonical")
            }
            Self::WrongFeePayer(position) => write!(f, "the verify_intent at {position} names another fee payer"),
            Self::PayersDiffer => f.write_str("the verify_intent instructions name different rent payers"),
            Self::ExpiriesDiffer => f.write_str("the verify_intent instructions name different expiries"),
            Self::FlowsDiffer => f.write_str("the verify_intent instructions name different flows"),
            Self::PrivateIntentUnknown(position) => write!(
                f,
                "the verify_intent at {position} holds a private intent, and the caller knows none that it blanks"
            ),
            Self::FlowIntentUnknown(position) => write!(
                f,
                "the verify_intent at {position} holds a blanked flow intent, and the caller knows none that it blanks"
            ),
            Self::NotAVersion(address) => write!(f, "{} is not the version account of its document", base58(address)),
        }
    }
}

impl std::error::Error for VerifyError {}

/// One `verify_intent`, read in place from its instruction.
struct DecodedVerify<'t> {
    position: usize,
    instruction: &'t Instruction,
    intent: &'t [u8],
    outputs: &'t [u8],
    /// The bumps that `verify_intent` derives the implementation's program addresses with.
    bumps: &'t [u8],
    rent_cap: u64,
    expires_at: u64,
    /// A flow step's position and the flow's intent, or empty.
    flow: &'t [u8],
    /// The witnesses of the intent outputs, whose accounts end the instruction's accounts.
    nested: &'t [u8],
    segment: Range<usize>,
    built: Range<usize>,
}

/// The accounts that a segment's message still needs, or the message.
enum Part {
    Missing(Vec<Address>),
    Rendered(Box<Rendered>),
}

/// An intent's part of the message, the cluster that its implementation is for, and the spend that
/// a shielded recipe requires.
struct Rendered {
    part: MessagePart,
    cluster: Address,
    shielded: Option<ShieldedPart>,
}

/// The spend that a shielded recipe requires, and the pool that its built instructions call.
struct ShieldedPart {
    spend: ShieldedSpend,
    pool: Address,
}

/// Verifies `transaction` against `chain`, which holds the accounts that earlier steps asked for.
/// `known` holds the intents that the caller knows, such as the ones of its plan request. A private
/// intent goes onchain with its private inputs blanked, so the message renders from the one of
/// `known` that blanks to the onchain bytes.
pub fn verify_transaction<C: Chain>(
    transaction: &Transaction,
    chain: &C,
    known: &[&[u8]],
) -> Result<VerifyStep, VerifyError> {
    verify_transaction_labeled(transaction, chain, known, None)
}

/// [`verify_transaction`] for a signer with a book: each message prints the book's labels, as the
/// planner renders them (`crate::labels`).
pub fn verify_transaction_labeled<C: Chain>(
    transaction: &Transaction,
    chain: &C,
    known: &[&[u8]],
    book: Option<&Address>,
) -> Result<VerifyStep, VerifyError> {
    let verifies = decode_all(transaction)?;
    let rent_payer = verifies.first().map(|verify| account(verify, RENT_PAYER)).transpose()?;

    if verifies.iter().any(|verify| account(verify, RENT_PAYER).ok() != rent_payer) {
        return Err(VerifyError::PayersDiffer);
    }

    let expires_at = verifies.first().map(|verify| verify.expires_at);

    if verifies.iter().any(|verify| Some(verify.expires_at) != expires_at) {
        return Err(VerifyError::ExpiriesDiffer);
    }

    let rent_payer = rent_payer.unwrap_or(transaction.fee_payer);
    let payers = Payers { fee: &transaction.fee_payer, rent: &rent_payer };
    let signers = transaction.signers();
    let intents = verifies.iter().map(|verify| full_intent(verify, chain, known)).collect::<Result<Vec<_>, _>>()?;
    let parts = verifies
        .iter()
        .zip(&intents)
        .map(|(verify, intent)| {
            let whole = intent.as_ref().map(|whole| whole.bytes.as_slice());

            part(verify, whole, payers, chain, Labeled { book, signers: &signers })
        })
        .collect::<Result<Vec<_>, _>>()?;

    let flow = resolve_flow(&verifies, &intents, payers, chain, known)?;
    let flow_missing = match &flow {
        FlowResolved::Missing(addresses) => addresses.as_slice(),
        FlowResolved::None | FlowResolved::Part(_) => &[],
    };
    let missing: Vec<Address> = parts
        .iter()
        .filter_map(|part| if let Part::Missing(addresses) = part { Some(addresses.as_slice()) } else { None })
        .chain([flow_missing])
        .flatten()
        .fold(Vec::new(), |mut missing, address| {
            if !missing.contains(address) {
                missing.push(*address);
            }

            missing
        });

    if !missing.is_empty() {
        return Ok(VerifyStep::Fetch(missing));
    }

    let rendered: Vec<Rendered> = parts
        .into_iter()
        .filter_map(|part| if let Part::Rendered(rendered) = part { Some(*rendered) } else { None })
        .collect();
    let cluster = rendered.first().map(|part| part.cluster);

    if rendered.iter().any(|part| Some(part.cluster) != cluster) {
        return Err(PlanError::ClustersDiffer.into());
    }

    verifies.iter().zip(&rendered).try_for_each(|(verify, part)| match &part.shielded {
        Some(shielded) => {
            let built =
                transaction.instructions.get(verify.built.clone()).ok_or(VerifyError::BadSegment(verify.position))?;

            shielded::check_built(built, &shielded.spend, shielded.pool, rent_payer).map_err(VerifyError::from)
        }
        None => Ok(()),
    })?;

    let parts: Vec<MessagePart> = rendered.iter().map(|rendered| rendered.part.clone()).collect();
    let header = MessageHeader {
        cluster: cluster.as_ref(),
        expires_at,
        payers,
        priority_fee_lamports: transaction.priority_fee_lamports,
        flow: if let FlowResolved::Part(part) = &flow { Some(part) } else { None },
    };
    let in_segment = |position: &usize| verifies.iter().any(|verify| verify.segment.contains(position));
    let unverified = (0..transaction.instructions.len())
        .filter(|position| !in_segment(position))
        .filter(|position| transaction.instructions.get(*position).is_some_and(|instruction| !instruction.is_budget()))
        .collect();

    Ok(VerifyStep::Done(Box::new(VerifiedTransaction {
        message: plan_message(&header, &parts),
        intents: verifies
            .iter()
            .zip(rendered)
            .map(|(verify, part)| VerifiedIntent {
                verify: verify.position,
                built: verify.built.clone(),
                segment: verify.segment.clone(),
                spend: part.shielded.map(|shielded| shielded.spend),
            })
            .collect(),
        unverified,
    })))
}

/// The flow that a transaction is a step of, as its `verify_intent` states it.
enum FlowResolved {
    None,
    Missing(Vec<Address>),
    Part(FlowPart),
}

/// Every `verify_intent` names the same flow, and they are its consecutive steps, each with the
/// inputs that the flow binds. A recovery is the transaction's only intent. `step_intents` are the
/// steps' whole intents, once their documents are loaded. The flow renders from the one of `known`
/// that blanks to each step's onchain flow intent.
fn resolve_flow<C: Chain>(
    verifies: &[DecodedVerify<'_>],
    step_intents: &[Option<WholeIntent>],
    payers: Payers<'_>,
    chain: &C,
    known: &[&[u8]],
) -> Result<FlowResolved, VerifyError> {
    let Some(first) = verifies.first() else { return Ok(FlowResolved::None) };
    let Some(intent) = first.flow.get(1..) else {
        return match verifies.iter().all(|verify| verify.flow.is_empty()) {
            true => Ok(FlowResolved::None),
            false => Err(VerifyError::FlowsDiffer),
        };
    };

    let bad = || VerifyError::BadVerifyIntent(first.position);
    let outer = Intent::parse(intent).map_err(|_| bad())?;
    let [interface_address, implementation_address] = crate::registry::intent_versions(&outer)?;
    let (Some(interface), Some(implementation)) =
        (chain.account(&interface_address), chain.account(&implementation_address))
    else {
        return Ok(FlowResolved::Missing(vec![interface_address, implementation_address]));
    };
    let onchain = FlowStep::of_data(
        document(&interface_address, &interface, DocumentKind::Interface, outer.interface())?,
        document(&implementation_address, &implementation, DocumentKind::Implementation, outer.implementation())?,
        first.flow,
    )
    .ok_or_else(bad)?;

    let consecutive = verifies
        .iter()
        .zip(0u8..)
        .all(|(verify, offset)| verify.flow.first().copied() == onchain.at(offset).ok().map(|step| step.position()));

    if !consecutive {
        return Err(VerifyError::FlowsDiffer);
    }

    let Some(step_intents) = step_intents.iter().map(Option::as_ref).collect::<Option<Vec<_>>>() else {
        return Ok(FlowResolved::None);
    };
    let blanks_to_onchain = |whole: &[u8]| {
        verifies.iter().zip(&step_intents).zip(0u8..).all(|((verify, step_intent), offset)| {
            let step = FlowStep { intent: whole, ..onchain }.at(offset);

            step.and_then(|step| step.data(step_intent.private_inputs)).ok().as_deref() == Some(verify.flow)
        })
    };
    let whole = known
        .iter()
        .copied()
        .find(|whole| blanks_to_onchain(whole))
        .ok_or(VerifyError::FlowIntentUnknown(first.position))?;
    let flow = FlowStep { intent: whole, ..onchain };

    step_intents.iter().zip(0u8..).try_for_each(|(step_intent, offset)| {
        let intent = Intent::parse(&step_intent.bytes).map_err(|_| bad())?;

        flow.at(offset)?.check_binding(&intent, payers).map_err(VerifyError::from)
    })?;

    let step_private: Vec<u64> = step_intents.iter().map(|step_intent| step_intent.private_inputs).collect();

    Ok(match flow.render(payers, chain, &step_private)? {
        FlowRender::Missing(addresses) => FlowResolved::Missing(addresses),
        FlowRender::Rendered(part) => FlowResolved::Part(part),
    })
}

/// Every `verify_intent` of the transaction, in order. No segment may hold another `verify_intent`.
fn decode_all(transaction: &Transaction) -> Result<Vec<DecodedVerify<'_>>, VerifyError> {
    let discriminator = verify_intent_discriminator();
    let verifies = transaction
        .instructions
        .iter()
        .enumerate()
        .filter(|(_, instruction)| {
            instruction.program == REGISTRY_PROGRAM && instruction.data.starts_with(&discriminator)
        })
        .map(|(position, instruction)| decode(transaction, position, instruction))
        .collect::<Result<Vec<_>, _>>()?;

    let nested = verifies.iter().find(|verify| {
        verifies.iter().any(|other| other.position != verify.position && verify.segment.contains(&other.position))
    });

    match nested {
        Some(verify) => Err(VerifyError::BadSegment(verify.position)),
        None => Ok(verifies),
    }
}

fn decode<'t>(
    transaction: &'t Transaction,
    position: usize,
    instruction: &'t Instruction,
) -> Result<DecodedVerify<'t>, VerifyError> {
    let bad = || VerifyError::BadVerifyIntent(position);
    let mut data = Reader(instruction.data.get(8..).ok_or_else(bad)?);
    let intent = data.bytes().ok_or_else(bad)?;
    data.bytes().ok_or_else(bad)?;
    let outputs = data.bytes().ok_or_else(bad)?;
    let bumps = data.bytes().ok_or_else(bad)?;
    data.bytes().ok_or_else(bad)?;
    let Some((rent_cap, [_guarded, snapshots, built, checks, rest @ ..])) = data.0.split_first_chunk::<8>() else {
        return Err(bad());
    };
    let rent_cap = u64::from_le_bytes(*rent_cap);
    let (expires_at, rest) = rest.split_first_chunk::<8>().ok_or_else(bad)?;
    let (snapshots, built, checks) = (*snapshots, *built, *checks);
    let mut flow_reader = Reader(rest);
    let flow = flow_reader.bytes().ok_or_else(bad)?;
    let nested = flow_reader.bytes().ok_or_else(bad)?;

    if !flow_reader.0.is_empty() {
        return Err(bad());
    }

    if instruction.accounts.get(FEE_PAYER).map(|meta| meta.address) != Some(transaction.fee_payer) {
        return Err(VerifyError::WrongFeePayer(position));
    }

    let start = position.checked_add(1).ok_or_else(bad)?;
    let built_start = start.checked_add(usize::from(snapshots)).ok_or_else(bad)?;
    let built_end = built_start.checked_add(usize::from(built)).ok_or_else(bad)?;
    let end = built_end.checked_add(usize::from(checks)).ok_or_else(bad)?;

    if end > transaction.instructions.len() {
        return Err(VerifyError::BadSegment(position));
    }

    Ok(DecodedVerify {
        position,
        instruction,
        intent,
        outputs,
        bumps,
        rent_cap,
        expires_at: u64::from_le_bytes(*expires_at),
        flow,
        nested,
        segment: position..end,
        built: built_start..built_end,
    })
}

/// An intent with no input blanked, and which of its inputs its implementation keeps private.
struct WholeIntent {
    bytes: Vec<u8>,
    private_inputs: u64,
}

/// The whole intent that a `verify_intent` holds: its bytes, or for a private intent the one of
/// `known` whose private inputs blank to them. `None` until the version accounts are loaded.
fn full_intent<C: Chain>(
    verify: &DecodedVerify<'_>,
    chain: &C,
    known: &[&[u8]],
) -> Result<Option<WholeIntent>, VerifyError> {
    let bad = || VerifyError::BadVerifyIntent(verify.position);
    let intent = Intent::parse(verify.intent).map_err(|_| bad())?;
    let interface_version = account(verify, INTERFACE_VERSION)?;
    let implementation_version = account(verify, IMPLEMENTATION_VERSION)?;

    let (Some(interface), Some(implementation)) =
        (chain.account(&interface_version), chain.account(&implementation_version))
    else {
        return Ok(None);
    };

    let interface = document(&interface_version, &interface, DocumentKind::Interface, intent.interface())?;
    let implementation =
        document(&implementation_version, &implementation, DocumentKind::Implementation, intent.implementation())?;
    let interface = Interface::parse(interface).map_err(PlanError::from)?;
    let implementation = Implementation::parse(implementation).map_err(PlanError::from)?;

    let private_inputs = implementation.private_inputs().map_err(PlanError::from)?;

    if private_inputs == 0 {
        return Ok(Some(WholeIntent { bytes: verify.intent.to_vec(), private_inputs }));
    }

    let blanks_to_onchain = |whole: &[u8]| {
        let mut blanked = whole.to_vec();
        blank_private_inputs(&mut blanked, &interface, &implementation).is_ok() && blanked == verify.intent
    };

    known
        .iter()
        .find(|whole| blanks_to_onchain(whole))
        .map(|whole| Some(WholeIntent { bytes: whole.to_vec(), private_inputs }))
        .ok_or(VerifyError::PrivateIntentUnknown(verify.position))
}

/// The signer's book, and the accounts that sign the transaction, one of which must own it.
#[derive(Clone, Copy)]
struct Labeled<'l> {
    book: Option<&'l Address>,
    signers: &'l [Address],
}

/// The intent's part of the message, rendered from the documents in the version accounts and the
/// whole intent.
fn part<C: Chain>(
    verify: &DecodedVerify<'_>,
    whole: Option<&[u8]>,
    payers: Payers<'_>,
    chain: &C,
    labeled: Labeled<'_>,
) -> Result<Part, VerifyError> {
    let book = labeled.book;
    let intent = Intent::parse(verify.intent).map_err(|_| VerifyError::BadVerifyIntent(verify.position))?;
    let interface_version = account(verify, INTERFACE_VERSION)?;
    let implementation_version = account(verify, IMPLEMENTATION_VERSION)?;

    let (Some(interface), Some(implementation)) =
        (chain.account(&interface_version), chain.account(&implementation_version))
    else {
        return Ok(Part::Missing(vec![interface_version, implementation_version]));
    };

    let interface = document(&interface_version, &interface, DocumentKind::Interface, intent.interface())?;
    let implementation =
        document(&implementation_version, &implementation, DocumentKind::Implementation, intent.implementation())?;
    let whole = whole.ok_or(VerifyError::BadVerifyIntent(verify.position))?;
    let mut recipe = Recipe::parse(interface, implementation, whole, payers).map_err(PlanError::from)?;

    if let Resolution::Missing(missing) = recipe.resolve(chain).map_err(PlanError::from)? {
        return Ok(Part::Missing(missing.addresses().copied().collect()));
    }

    if recipe.bumps().map_err(PlanError::from)?.as_slice() != verify.bumps {
        return Err(VerifyError::NonCanonicalBump(verify.position));
    }

    if let Some(book) = book.filter(|book| chain.account(book).is_none()) {
        return Ok(Part::Missing(vec![*book]));
    }

    let names: Vec<Name> =
        book_names(chain, book, labeled.signers)?.into_iter().chain(own_names(&recipe, chain)?).collect();
    let nested = decode_witnesses(verify.nested).ok_or(VerifyError::BadVerifyIntent(verify.position))?;
    let intents = match witness_messages(verify, &nested, chain, &names)? {
        Witnessed::Missing(addresses) => return Ok(Part::Missing(addresses)),
        Witnessed::Rendered(messages) => messages,
    };
    let stated_intent = match stated_message(&recipe, nested.stated_build, chain, &names)? {
        StatedMessage::Missing(addresses) => return Ok(Part::Missing(addresses)),
        StatedMessage::Rendered(message) => message,
    };
    let values = Values {
        recipe: &recipe,
        chain,
        outputs: verify.outputs,
        intents: &intents,
        stated_intent: stated_intent.as_deref(),
        names: &names,
        unbound: 0,
    };
    let missing: Vec<Address> = values
        .message_accounts()
        .map_err(PlanError::from)?
        .into_iter()
        .filter(|address| chain.account(address).is_none())
        .collect();

    if !missing.is_empty() {
        return Ok(Part::Missing(missing));
    }

    let message = message_part(&values)?;
    let shielded = match recipe.implementation().recipe().map_err(PlanError::from)? {
        RecipeKind::Shielded => {
            let circuit = shielded::circuit_address(&recipe)?;

            if chain.account(&circuit).is_none() {
                return Ok(Part::Missing(vec![circuit]));
            }

            Some(ShieldedPart { spend: shielded::spend(&recipe, chain)?, pool: shielded::pool(&recipe)? })
        }
        RecipeKind::Static
        | RecipeKind::Program
        | RecipeKind::Remote
        | RecipeKind::RemoteTransaction
        | RecipeKind::Flow
        | RecipeKind::Read
        | RecipeKind::RemoteOutputs => None,
    };

    Ok(Part::Rendered(Box::new(Rendered {
        part: message.with_rent_cap(verify.rent_cap),
        cluster: *recipe.implementation().cluster(),
        shielded,
    })))
}

/// The names of the recipe's implementation, which the message and each nested message print.
fn own_names<C: Chain>(recipe: &Recipe<'_>, chain: &C) -> Result<Vec<Name>, VerifyError> {
    let values = Values::new(recipe, chain);

    Ok(values.own_names().map_err(PlanError::from)?)
}

/// The accounts that the witnesses' messages still need, or the messages in order.
enum Witnessed {
    Missing(Vec<Address>),
    Rendered(Vec<String>),
}

/// Each witness's message, with the outer message's `names`. `verify_intent` checks each witness
/// against its intent output, so the verifier only renders it, from the witness's documents and
/// accounts.
fn witness_messages<C: Chain>(
    verify: &DecodedVerify<'_>,
    nested: &crate::witness::DecodedNested<'_>,
    chain: &C,
    names: &[Name],
) -> Result<Witnessed, VerifyError> {
    let bad = || VerifyError::BadVerifyIntent(verify.position);
    let witnesses = &nested.witnesses;
    let total: usize = witnesses.iter().map(|witness| witness.accounts_len).sum();
    let stated_len = nested.stated_accounts();
    let accounts = &verify.instruction.accounts;
    let end = accounts.len().checked_sub(stated_len).ok_or_else(bad)?;
    let mut rest = accounts.get(end.checked_sub(total).ok_or_else(bad)?..end).ok_or_else(bad)?;
    let mut missing = Vec::new();
    let mut messages = Vec::new();

    for witness in witnesses {
        let (own, tail) = rest.split_at_checked(witness.accounts_len).ok_or_else(bad)?;
        rest = tail;

        match witness_message(witness, own, chain, verify.position, names)? {
            Witnessed::Missing(addresses) => missing.extend(addresses),
            Witnessed::Rendered(rendered) => messages.extend(rendered),
        }
    }

    Ok(if missing.is_empty() { Witnessed::Rendered(messages) } else { Witnessed::Missing(missing) })
}

/// The two indexes and the two versions come before a witness's other accounts.
const WITNESS_INTERFACE_VERSION: usize = 2;
const WITNESS_IMPLEMENTATION_VERSION: usize = 3;
const WITNESS_FIXED_ACCOUNTS: usize = 4;

fn witness_message<C: Chain>(
    witness: &DecodedWitness<'_>,
    accounts: &[crate::AccountMeta],
    chain: &C,
    position: usize,
    names: &[Name],
) -> Result<Witnessed, VerifyError> {
    let address =
        |index: usize| accounts.get(index).map(|meta| meta.address).ok_or(VerifyError::BadVerifyIntent(position));
    let rent_payer = address(WITNESS_FIXED_ACCOUNTS.saturating_add(witness.rent_payer))?;
    let payers = Payers { fee: &rent_payer, rent: &rent_payer };
    let own = WitnessedIntent { intent: witness.intent, outputs: witness.outputs, fixed: 0 };

    if witness.steps.is_empty() {
        return Ok(match witness_part(&own, accounts, payers, chain, position, names)? {
            PartText::Missing(addresses) => Witnessed::Missing(addresses),
            PartText::Rendered(text) => Witnessed::Rendered(vec![text]),
        });
    }

    let steps = crate::witness::decode_steps(witness.steps).ok_or(VerifyError::BadVerifyIntent(position))?;
    let flow_version = address(WITNESS_IMPLEMENTATION_VERSION)?;
    let Some(flow_account) = chain.account(&flow_version) else {
        return Ok(Witnessed::Missing(vec![flow_version]));
    };
    let flow_intent = Intent::parse(witness.intent).map_err(|_| VerifyError::BadVerifyIntent(position))?;
    let flow_document =
        document(&flow_version, &flow_account, DocumentKind::Implementation, flow_intent.implementation())?;
    let step_intents = steps
        .iter()
        .zip(0u8..)
        .map(|(step, step_position)| {
            let tagged = StepIntent::read_tagged(step.intent).map_err(|_| VerifyError::BadVerifyIntent(position))?;

            sdp_intents_render::stated_step_intent(flow_document, witness.intent, step_position, tagged)
                .map_err(|_| VerifyError::BadVerifyIntent(position))
        })
        .collect::<Result<Vec<_>, _>>()?;

    let parts = steps
        .iter()
        .zip(&step_intents)
        .map(|(step, intent)| {
            let step = WitnessedIntent {
                intent,
                outputs: step.outputs,
                fixed: WITNESS_FIXED_ACCOUNTS.saturating_add(step.fixed),
            };

            witness_part(&step, accounts, payers, chain, position, names)
        })
        .chain([witness_part(&WitnessedIntent { outputs: &[], ..own }, accounts, payers, chain, position, names)])
        .collect::<Result<Vec<_>, _>>()?;

    let missing: Vec<Address> = parts.iter().filter_map(PartText::missing).flatten().copied().collect();

    if !missing.is_empty() {
        return Ok(Witnessed::Missing(missing));
    }

    let mut texts: Vec<String> = parts.into_iter().filter_map(PartText::text).collect();
    let flow = texts.pop().ok_or(VerifyError::BadVerifyIntent(position))?;

    Ok(Witnessed::Rendered(vec![sdp_intents_render::flow_text(&flow, &texts)]))
}

/// The message of a witness, or of a step of a witnessed flow, or the accounts that it still needs.
enum PartText {
    Missing(Vec<Address>),
    Rendered(String),
}

impl PartText {
    fn missing(&self) -> Option<&[Address]> {
        match self {
            Self::Missing(addresses) => Some(addresses),
            Self::Rendered(_) => None,
        }
    }

    fn text(self) -> Option<String> {
        match self {
            Self::Rendered(text) => Some(text),
            Self::Missing(_) => None,
        }
    }
}

/// A witness, or a step of a witnessed flow: its intent, its outputs, and where its two indexes and
/// two versions start in the witness's accounts.
#[derive(Clone, Copy)]
struct WitnessedIntent<'d> {
    intent: &'d [u8],
    outputs: &'d [u8],
    fixed: usize,
}

/// The intent's outcome, with the outer message's `names`.
fn witness_part<C: Chain>(
    witnessed: &WitnessedIntent<'_>,
    accounts: &[crate::AccountMeta],
    payers: Payers<'_>,
    chain: &C,
    position: usize,
    names: &[Name],
) -> Result<PartText, VerifyError> {
    let address =
        |index: usize| accounts.get(index).map(|meta| meta.address).ok_or(VerifyError::BadVerifyIntent(position));
    let intent = Intent::parse(witnessed.intent).map_err(|_| VerifyError::BadVerifyIntent(position))?;
    let interface_version = address(witnessed.fixed.saturating_add(WITNESS_INTERFACE_VERSION))?;
    let implementation_version = address(witnessed.fixed.saturating_add(WITNESS_IMPLEMENTATION_VERSION))?;

    let (Some(interface), Some(implementation)) =
        (chain.account(&interface_version), chain.account(&implementation_version))
    else {
        return Ok(PartText::Missing(vec![interface_version, implementation_version]));
    };

    let interface = document(&interface_version, &interface, DocumentKind::Interface, intent.interface())?;
    let implementation =
        document(&implementation_version, &implementation, DocumentKind::Implementation, intent.implementation())?;
    let mut recipe = Recipe::parse(interface, implementation, witnessed.intent, payers).map_err(PlanError::from)?;
    let flow = recipe.implementation().recipe().map_err(PlanError::from)? == RecipeKind::Flow;

    if !flow {
        if let Resolution::Missing(missing) = recipe.resolve(chain).map_err(PlanError::from)? {
            return Ok(PartText::Missing(missing.addresses().copied().collect()));
        }
    }

    let values = Values { outputs: witnessed.outputs, names, ..Values::new(&recipe, chain) };
    let missing: Vec<Address> = values
        .message_accounts()
        .map_err(PlanError::from)?
        .into_iter()
        .filter(|address| chain.account(address).is_none())
        .collect();

    if !missing.is_empty() {
        return Ok(PartText::Missing(missing));
    }

    let template = recipe.implementation().message().map_err(PlanError::from)?;

    Ok(PartText::Rendered(values.render(template, Column::Message).map_err(PlanError::from)?))
}

/// The document in a version account that the registry owns at the address of `id`.
fn document<'c>(
    address: &Address,
    account: &sdp_intents_engine::AccountData<'c>,
    kind: DocumentKind,
    id: &sdp_intents_spec::wire::DocumentIdV1,
) -> Result<&'c [u8], VerifyError> {
    if *account.owner != REGISTRY_PROGRAM || version_address(kind, id)? != *address {
        return Err(VerifyError::NotAVersion(*address));
    }

    account.data.get(VERSION_HEADER_LEN..).ok_or(VerifyError::NotAVersion(*address))
}

fn account(verify: &DecodedVerify<'_>, index: usize) -> Result<Address, VerifyError> {
    verify.instruction.accounts.get(index).map(|meta| meta.address).ok_or(VerifyError::BadVerifyIntent(verify.position))
}

/// Reads borsh `Vec<u8>` arguments from the front of the data.
struct Reader<'d>(&'d [u8]);

impl<'d> Reader<'d> {
    fn bytes(&mut self) -> Option<&'d [u8]> {
        let (len, rest) = self.0.split_first_chunk::<4>()?;
        let (bytes, rest) = rest.split_at_checked(usize::try_from(u32::from_le_bytes(*len)).ok()?)?;
        self.0 = rest;

        Some(bytes)
    }
}
