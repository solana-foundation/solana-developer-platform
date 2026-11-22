use core::ops::Range;

use sdp_intents_engine::{Chain, Payers, Recipe};
use sdp_intents_spec::builder::Ready;
use sdp_intents_spec::{Address, ValueRef, ValueSource};

use sdp_intents_render::{base58, sol, utc_time, MessagePart, Table, Values};

use crate::flow_step::FlowPart;
use crate::{FrozenTransaction, Instruction, PlanError, RequiredSignature, SignerRole, Transaction};

/// The plan of one or more intents: what the signers read, and the transaction they sign.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    /// What a signer reads and signs once for the whole transaction: each intent's implementation message,
    /// documents, and onchain checks, then the payers and the priority fee.
    pub message: String,
    /// Each intent, in the order of its segment in the transaction.
    pub intents: Vec<PlannedIntent>,
    pub transaction: Transaction,
    pub signatures: Vec<RequiredSignature>,
    pub units_consumed: u64,
    /// The compute units of each instruction in the last simulation, which ran the whole
    /// transaction. A builtin program logs no units, so its entry is `None`.
    pub units_by_instruction: Vec<Option<u64>>,
    /// The provider's transaction, when the plan is one. A signer signs its message as it is.
    pub frozen: Option<FrozenTransaction>,
    /// The flow's whole intent, when the plan is a step of a flow. `verify_intent` holds it with
    /// the inputs that the step does not show blanked, so a signer's verifier reads it from here.
    pub flow_intent: Option<Vec<u8>>,
}

/// One intent of a plan, and where its segment is in the transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedIntent {
    /// The whole intent document. A private intent goes onchain with its private inputs blanked,
    /// so a signer's verifier reads its message from this.
    pub intent: Vec<u8>,
    /// The intent's part of the message with no rent, `<outcome> || <details>`, as the registry's
    /// `check_intent_message` renders it.
    pub text: String,
    /// The mints and the organization that the message names, which a renderer reads.
    pub message_accounts: Vec<Address>,
    pub input_accounts: Vec<Address>,
    /// The interface's display, for people.
    pub display: String,
    /// The SHA-256 of the interface and the implementation documents.
    pub digests: Digests,
    pub builder: Option<Address>,
    /// The interface's outputs, in order, in borsh.
    pub outputs: Vec<u8>,
    pub builder_simulations: usize,
    /// The position of the intent's `verify_intent`, when the intent keeps it.
    pub verify: Option<usize>,
    /// The positions of the instructions that the recipe built.
    pub span: Range<usize>,
    /// The signer's labels that the message prints, which `check_intent_digest` takes as hints.
    pub labels: Option<crate::labels::PlannedLabels>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Digests {
    pub interface: [u8; 32],
    pub implementation: [u8; 32],
}

/// The builder program of a program recipe.
pub(crate) fn builder_program(recipe: &Recipe<'_>) -> Option<Address> {
    let implementation = recipe.implementation();
    let call = implementation.instructions().ok()?.first()?;

    (implementation.recipe().ok()? == sdp_intents_spec::RecipeKind::Program)
        .then(|| recipe.address(call.program).copied())
        .flatten()
}

/// The parts of the plan message that no intent holds.
pub(crate) struct MessageHeader<'h> {
    pub(crate) cluster: Option<&'h Address>,
    pub(crate) expires_at: Option<u64>,
    pub(crate) payers: Payers<'h>,
    pub(crate) priority_fee_lamports: u64,
    /// The flow that the plan is a step of.
    pub(crate) flow: Option<&'h FlowPart>,
}

/// The plan message, outcome first: `<outcomes> || intents on <cluster> | expires <UTC time> |
/// paid by <payer> | priority fee <SOL> SOL || <details>`. A zero priority fee is left out. A flow's
/// step starts `step <i> of <n>: <outcome> || flow <id>: <the flow's outcome> | <n> approvals`,
/// then each stopping point, and its recovery starts `recover after step <i> of <n>: …`. A plan of
/// several steps starts `steps <i>-<j> of <n>`, with an outcome for each step. With more than one intent, each
/// outcome and each detail starts with `<number>: `, and `||` separates them.
pub(crate) fn plan_message(header: &MessageHeader<'_>, parts: &[MessagePart]) -> String {
    let numbered = |texts: Vec<&str>| match texts.as_slice() {
        [one] => (*one).to_owned(),
        _ => (1usize..).zip(texts).map(|(number, text)| format!("{number}: {text}")).collect::<Vec<_>>().join(" || "),
    };
    let outcomes = numbered(parts.iter().map(|part| part.outcome.as_str()).collect());
    let outcomes = match header.flow {
        Some(flow) => {
            let [first, last] = [flow.step, flow.last].map(|step| u16::from(step).saturating_add(1));
            let place = match (flow.recovery, first == last) {
                (true, _) => format!("recover after step {first}"),
                (false, true) => format!("step {first}"),
                (false, false) => format!("steps {first}-{last}"),
            };

            format!("{place} of {}: {outcomes} || {}", flow.steps, flow.text())
        }
        None => outcomes,
    };
    let details = numbered(parts.iter().map(|part| part.details.as_str()).collect());

    let cluster = header.cluster.map_or_else(String::new, |cluster| {
        format!(" on {}", sdp_intents_spec::cluster::name(cluster).map_or_else(|| base58(cluster), str::to_owned))
    });
    let expires = header.expires_at.map_or_else(String::new, |time| format!(" | expires {}", utc_time(time)));
    let payers = match header.payers.fee == header.payers.rent {
        true => format!("paid by {}", base58(header.payers.fee)),
        false => format!("fee paid by {} | rent paid by {}", base58(header.payers.fee), base58(header.payers.rent)),
    };
    let priority_fee = match header.priority_fee_lamports {
        0 => String::new(),
        lamports => format!(" | priority fee {} SOL", sol(lamports)),
    };

    format!("{outcomes} || intents{cluster}{expires} | {payers}{priority_fee} || {details}")
}

/// What the recipe built: the instructions, the new accounts a builder signs for, and the outputs.
pub(crate) struct Built {
    pub(crate) instructions: Vec<Instruction>,
    pub(crate) signers: Vec<Address>,
    pub(crate) outputs: Vec<u8>,
    /// The canonical bumps of a builder's program addresses, which `verify_intent` passes back.
    pub(crate) builder_bumps: Vec<u8>,
    /// The provider's transaction of a remote recipe that returns one.
    pub(crate) frozen: Option<FrozenTransaction>,
    /// The witness of each intent output, in order.
    pub(crate) witnesses: Vec<crate::witness::PlannedWitness>,
}

impl Built {
    /// A static recipe binds each output to an account, and an address in borsh is its 32 bytes.
    pub(crate) fn from_static<C: Chain>(recipe: &Recipe<'_>, chain: &C) -> Result<Self, PlanError> {
        let instructions = recipe
            .instructions(chain)?
            .map(|built| built.and_then(|built| Instruction::built(&built)))
            .collect::<Result<Vec<_>, _>>()?;
        let outputs = (0u8..)
            .take(recipe.interface().outputs()?.len())
            .map(|output| recipe.output_address(output).map(|address| address.0))
            .collect::<Result<Vec<_>, _>>()?;

        Ok(Self {
            instructions,
            signers: Vec::new(),
            outputs: outputs.concat(),
            builder_bumps: Vec::new(),
            frozen: None,
            witnesses: Vec::new(),
        })
    }

    /// A builder's result. Each output that the implementation binds must be the address of its
    /// account.
    pub(crate) fn from_ready(recipe: &Recipe<'_>, ready: &Ready<'_>) -> Result<Self, PlanError> {
        recipe.check_bound_outputs(ready.outputs()?)?;

        let payers = recipe.payers();
        let instructions = ready
            .instructions()?
            .map(|instruction| instruction.and_then(|instruction| Instruction::ready(&instruction, payers)))
            .collect::<Result<Vec<_>, _>>()?;

        Ok(Self {
            instructions,
            signers: ready.signers()?.to_vec(),
            outputs: ready.outputs()?.to_vec(),
            builder_bumps: ready.bumps()?.to_vec(),
            frozen: None,
            witnesses: Vec::new(),
        })
    }

    /// The role of each account of the instructions, in order, as a builder writes them.
    pub(crate) fn roles(&self) -> Vec<u8> {
        self.instructions
            .iter()
            .flat_map(|instruction| instruction.accounts.iter().map(|meta| u8::from(meta.role)))
            .collect()
    }
}

/// The name of the organization at `publisher`. The registry owns the account, and the account's
/// address derives from the name, so the name cannot belong to another organization.
pub(crate) fn organization<C: Chain>(chain: &C, publisher: &Address) -> Result<String, PlanError> {
    let account = chain.account(publisher).ok_or(PlanError::Unresolved)?;
    let not_organization = || PlanError::NotAnOrganization(*publisher);

    if *account.owner != sdp_intents_registry_client::REGISTRY_PROGRAM {
        return Err(not_organization());
    }

    let view = sdp_intents_registry_client::OrganizationView::parse(account.data).map_err(|_| not_organization())?;
    let name = view.name().map_err(|_| not_organization())?;

    match sdp_intents_registry_client::organization_address(name) {
        Ok(address) if address == *publisher => Ok(name.to_owned()),
        _ => Err(not_organization()),
    }
}

/// The intent's part of the plan message, with the publisher's name read from its account.
pub(crate) fn message_part<C: Chain>(values: &Values<'_, '_, C>) -> Result<MessagePart, PlanError> {
    let publisher = values.recipe.implementation().id().publisher;

    Ok(values.message(&organization(values.chain, &publisher)?)?)
}

/// Why each signer signs. A signer that is no payer, no signer input, and no builder account
/// has no reason to sign, so the plan refuses it.
pub(crate) fn signatures<C: Chain>(
    values: &Values<'_, '_, C>,
    transaction: &Transaction,
    built: &Built,
) -> Result<Vec<RequiredSignature>, PlanError> {
    let payers = values.recipe.payers();
    let inputs = values.recipe.interface().inputs()?;

    transaction
        .signers()
        .into_iter()
        .map(|address| {
            let input = (0u8..).zip(inputs).find(|(index, input)| {
                input.signer()
                    && values.address(ValueRef { source: ValueSource::Input, index: *index }, Table::Interface).ok()
                        == Some(address)
            });

            let role = match input {
                _ if address == *payers.fee => SignerRole::FeePayer,
                _ if address == *payers.rent => SignerRole::RentPayer,
                Some((_, input)) => {
                    SignerRole::Input(String::from_utf8_lossy(values.recipe.interface().text(input.name)?).into_owned())
                }
                None if built.signers.contains(&address) && built.frozen.is_some() => SignerRole::Provider,
                None if built.signers.contains(&address) => SignerRole::Builder,
                None => return Err(PlanError::UnknownSigner(address)),
            };

            Ok(RequiredSignature { address, role })
        })
        .collect()
}
