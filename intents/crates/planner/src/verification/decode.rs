use sdp_intents_engine::{blank_private_inputs, Chain};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Implementation, Intent, Interface};

use crate::registry::{verify_intent_discriminator, version_address, REGISTRY_PROGRAM, VERSION_HEADER_LEN};
use crate::{Instruction, PlanError, Transaction};

use super::{DecodedVerify, VerifyError, FEE_PAYER, IMPLEMENTATION_VERSION, INTERFACE_VERSION};
/// Every `verify_intent` of the transaction, in order. No segment may hold another `verify_intent`.
pub(super) fn decode_all(transaction: &Transaction) -> Result<Vec<DecodedVerify<'_>>, VerifyError> {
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
pub(super) struct WholeIntent {
    pub(super) bytes: Vec<u8>,
    pub(super) private_inputs: u64,
}

/// The whole intent that a `verify_intent` holds: its bytes, or for a private intent the one of
/// `known` whose private inputs blank to them. `None` until the version accounts are loaded.
pub(super) fn full_intent<C: Chain>(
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

/// The document in a version account that the registry owns at the address of `id`.
pub(super) fn document<'c>(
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

pub(super) fn account(verify: &DecodedVerify<'_>, index: usize) -> Result<Address, VerifyError> {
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
