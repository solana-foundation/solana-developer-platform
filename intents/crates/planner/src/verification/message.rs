use sdp_intents_engine::{Chain, Payers, Recipe, Resolution};
use sdp_intents_spec::builder::StepIntent;
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Intent, RecipeKind};

use crate::labels::book_names;
use crate::plan::message_part;
use crate::shielded::{self};
use crate::stated::{stated_message, StatedMessage};
use crate::witness::{decode_witnesses, DecodedWitness};
use crate::PlanError;
use sdp_intents_render::{Column, MessagePart, Name, Values};

use super::decode::{account, document};
use super::{DecodedVerify, Part, Rendered, ShieldedPart, VerifyError, IMPLEMENTATION_VERSION, INTERFACE_VERSION};
/// The signer's book, and the accounts that sign the transaction, one of which must own it.
#[derive(Clone, Copy)]
pub(super) struct Labeled<'l> {
    pub(super) book: Option<&'l Address>,
    pub(super) signers: &'l [Address],
}

/// The intent's part of the message, rendered from the documents in the version accounts and the
/// whole intent.
pub(super) fn part<C: Chain>(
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
    recipe_part(&recipe, chain, message, verify.rent_cap)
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

fn recipe_part<C: Chain>(
    recipe: &Recipe<'_>,
    chain: &C,
    message: MessagePart,
    rent_cap: u64,
) -> Result<Part, VerifyError> {
    let shielded = match recipe.implementation().recipe().map_err(PlanError::from)? {
        RecipeKind::Shielded => {
            let circuit = shielded::circuit_address(recipe)?;

            if chain.account(&circuit).is_none() {
                return Ok(Part::Missing(vec![circuit]));
            }

            Some(ShieldedPart { spend: shielded::spend(recipe, chain)?, pool: shielded::pool(recipe)? })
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
        part: message.with_rent_cap(rent_cap),
        cluster: *recipe.implementation().cluster(),
        shielded,
    })))
}
