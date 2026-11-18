//! The `verify_intent` instruction of the registry program, as the planner builds it into a segment.
//! `DESIGN.md`, section 4.6, gives its accounts and data.

use sha2::{Digest as _, Sha256};

use sdp_intents_engine::Recipe;
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{AccountRole, Address};

use crate::witness::PlannedWitness;
use crate::{AccountMeta, Instruction, Limit, PlanError};

pub use sdp_intents_registry_client::REGISTRY_PROGRAM;
pub(crate) use sdp_intents_spec::VERSION_HEADER_LEN;
/// `Sysvar1nstructions1111111111111111111111111`.
const INSTRUCTIONS_SYSVAR: Address = Address([
    6, 167, 213, 23, 24, 123, 209, 102, 53, 218, 212, 4, 85, 253, 194, 192, 193, 36, 198, 143, 33, 86, 117, 165, 219,
    186, 203, 95, 8, 0, 0, 0,
]);

/// What `verify_intent` reads, besides the recipe.
pub(crate) struct VerifyIntent<'v> {
    /// The intent document, which is the instruction's data.
    pub(crate) intent: &'v [u8],
    /// The accounts of a builder's last round.
    pub(crate) extra_accounts: &'v [Address],
    /// The builder's role of each account of its instructions, in order. A static recipe has none.
    pub(crate) builder_roles: Vec<u8>,
    /// The interface's outputs, in borsh, which `verify_intent` checks against the implementation.
    pub(crate) outputs: &'v [u8],
    /// The canonical bump of each program address of the implementation, in implementation order.
    pub(crate) bumps: &'v [u8],
    /// The canonical bumps of a builder's program addresses, which the builder call names as
    /// `{builder.bumps}`.
    pub(crate) builder_bumps: &'v [u8],
    /// The most that the rent payer spends on new accounts in the segment.
    pub(crate) rent_cap: u64,
    /// The Unix time after which `verify_intent` refuses to run.
    pub(crate) expires_at: u64,
    /// A flow step's position and the flow's intent, or empty.
    pub(crate) flow: &'v [u8],
    /// The accounts that the span can change, which the assertions guard.
    pub(crate) guarded: &'v [Address],
    pub(crate) counts: SegmentCounts,
    /// The witness of each intent output, whose accounts end the accounts.
    pub(crate) witnesses: &'v [PlannedWitness],
    /// The stated intent's build as a borsh `Vec<u8>`, or empty for a static recipe.
    pub(crate) stated_build: &'v [u8],
    /// The step intents of a stated flow.
    pub(crate) stated_steps: &'v [Vec<u8>],
}

/// The instructions of a segment after `verify_intent`, which `verify_intent` checks, so a signer
/// can read the segment from the data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SegmentCounts {
    pub(crate) snapshots: u8,
    pub(crate) built: u8,
    pub(crate) checks: u8,
}

impl VerifyIntent<'_> {
    /// The accounts are the instructions sysvar, the fee payer, the rent payer, the two indexes, the
    /// two version accounts, the implementation's account table, the extra accounts, and the guarded
    /// accounts. Each one is readonly.
    pub(crate) fn instruction(&self, recipe: &Recipe<'_>) -> Result<Instruction, PlanError> {
        let interface = recipe.interface().id();
        let implementation = recipe.implementation().id();
        let payers = recipe.payers();
        let registry = [
            INSTRUCTIONS_SYSVAR,
            *payers.fee,
            *payers.rent,
            index_address(DocumentKind::Interface, interface)?,
            index_address(DocumentKind::Implementation, implementation)?,
            version_address(DocumentKind::Interface, interface)?,
            version_address(DocumentKind::Implementation, implementation)?,
        ];
        let stated_indexes = stated_indexes(recipe, self.stated_steps)?;
        let table_len = recipe.implementation().accounts()?.len();
        let table = (0u8..)
            .take(table_len)
            .map(|account| recipe.address(account).copied().ok_or(PlanError::Unresolved))
            .collect::<Result<Vec<_>, _>>()?;

        let flow_version = match self.flow.split_first() {
            Some((_, flow_intent)) => {
                let flow_intent = sdp_intents_spec::Intent::parse(flow_intent)?;

                Some(version_address(DocumentKind::Implementation, flow_intent.implementation())?)
            }
            None => None,
        };
        let accounts = registry
            .into_iter()
            .chain(table)
            .chain(self.extra_accounts.iter().copied())
            .chain(self.guarded.iter().copied())
            .chain(flow_version)
            .chain(self.witnesses.iter().flat_map(|witness| witness.accounts.iter().copied()))
            .chain(stated_indexes.iter().flatten().copied())
            .map(|address| AccountMeta { address, role: AccountRole::Readonly })
            .collect();

        Ok(Instruction { program: REGISTRY_PROGRAM, accounts, data: self.data(stated_indexes.len())? })
    }

    /// The Anchor discriminator, then each argument in borsh: the intent, the builder roles, and the
    /// outputs as a `u32` length and the bytes, then the layout: the rent cap, the count of guarded
    /// accounts, the counts of the segment, and the expiry, then the flow context and the witnesses,
    /// each as a `Vec<u8>`. The witnesses are their count, then each one, or nothing.
    fn data(&self, stated_intents: usize) -> Result<Vec<u8>, PlanError> {
        let length = |bytes: &[u8]| {
            u32::try_from(bytes.len()).map_err(|_| PlanError::DoesNotFit {
                limit: Limit::Bytes,
                used: bytes.len(),
                max: u32::MAX as usize,
            })
        };
        let discriminator = verify_intent_discriminator();
        let guarded = u8::try_from(self.guarded.len()).map_err(|_| PlanError::DoesNotFit {
            limit: Limit::Accounts,
            used: self.guarded.len(),
            max: usize::from(u8::MAX),
        })?;
        let nested = nested(self.witnesses, stated_intents, self.stated_build)?;

        Ok([
            &discriminator[..],
            &length(self.intent)?.to_le_bytes(),
            self.intent,
            &length(&self.builder_roles)?.to_le_bytes(),
            &self.builder_roles,
            &length(self.outputs)?.to_le_bytes(),
            self.outputs,
            &length(self.bumps)?.to_le_bytes(),
            self.bumps,
            &length(self.builder_bumps)?.to_le_bytes(),
            self.builder_bumps,
            &self.rent_cap.to_le_bytes(),
            &[guarded, self.counts.snapshots, self.counts.built, self.counts.checks],
            &self.expires_at.to_le_bytes(),
            &length(self.flow)?.to_le_bytes(),
            self.flow,
            &length(&nested)?.to_le_bytes(),
            &nested,
        ]
        .concat())
    }
}

/// The nested intents as `verify_intent` takes them: the count of witnesses, each one, then the
/// count of stated intents, a stated flow's steps included, and the stated intent's build, or nothing.
fn nested(witnesses: &[PlannedWitness], stated_intents: usize, stated_build: &[u8]) -> Result<Vec<u8>, PlanError> {
    if witnesses.is_empty() && stated_intents == 0 {
        return Ok(Vec::new());
    }

    let byte = |count: usize| {
        u8::try_from(count).map_err(|_| PlanError::DoesNotFit {
            limit: Limit::Accounts,
            used: count,
            max: usize::from(u8::MAX),
        })
    };
    let witness_bytes: Vec<u8> = witnesses.iter().flat_map(|witness| witness.bytes.iter().copied()).collect();
    let build = if stated_intents == 0 { &[][..] } else { stated_build };

    Ok([&[byte(witnesses.len())?][..], &witness_bytes, &[byte(stated_intents)?], build].concat())
}

/// The interface index and the implementation index of the stated intent, and of each step of a
/// stated flow, whose approval `verify_intent` checks.
fn stated_indexes(recipe: &Recipe<'_>, steps: &[Vec<u8>]) -> Result<Vec<[Address; 2]>, PlanError> {
    let Some(stated) = recipe.stated_intent()? else { return Ok(Vec::new()) };
    let indexes = |intent: &[u8]| -> Result<[Address; 2], PlanError> {
        let intent = sdp_intents_spec::Intent::parse(intent)?;

        Ok([
            index_address(DocumentKind::Interface, intent.interface())?,
            index_address(DocumentKind::Implementation, intent.implementation())?,
        ])
    };

    core::iter::once(stated.document).chain(steps.iter().map(Vec::as_slice)).map(indexes).collect()
}

/// The Anchor discriminator of `verify_intent`: the first 8 bytes of the SHA-256 of
/// `global:verify_intent`.
pub(crate) fn verify_intent_discriminator() -> [u8; 8] {
    let digest: [u8; 32] = Sha256::digest(b"global:verify_intent").into();
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

pub(crate) fn index_address(kind: DocumentKind, id: &DocumentIdV1) -> Result<Address, PlanError> {
    sdp_intents_registry_client::index_address(kind, &id.publisher, &id.name_hash)
        .map_err(|_| PlanError::NoRegistryAddress)
}

pub(crate) fn version_address(kind: DocumentKind, id: &DocumentIdV1) -> Result<Address, PlanError> {
    sdp_intents_registry_client::version_address(kind, &id.publisher, &id.name_hash, &id.version)
        .map_err(|_| PlanError::NoRegistryAddress)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_constant_is_the_sysvar() {
        let base58 = |address: &Address| bs58::encode(address.0).into_string();

        assert_eq!(base58(&INSTRUCTIONS_SYSVAR), "Sysvar1nstructions1111111111111111111111111");
    }
}
