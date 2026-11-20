//! The onchain checks of a segment: `verify_intent`, and the Lighthouse snapshots and assertions
//! around the built instructions. The segment's simulation runs them with a placeholder rent cap,
//! and the planner builds them again with the rent cap that the simulation measures.

use sdp_intents_engine::{blank_private_inputs, Recipe};
use sdp_intents_lighthouse::{
    guarded_addresses, span_signers, Guard, GuardedAccount, LighthouseInstruction, Memory, LIGHTHOUSE_PROGRAM,
};
use sdp_intents_spec::{Address, RecipeKind};

use crate::plan::Built;
use crate::registry::{SegmentCounts, VerifyIntent};
use crate::{Account, AccountMeta, Instruction, PlanError};

/// The rent cap of the simulation, before it measures the rent. Any rent passes it.
pub(crate) const PLACEHOLDER_RENT_CAP: u64 = u64::MAX;

/// The instructions that the segment adds around its built instructions.
#[derive(Default)]
pub(crate) struct OnchainChecks {
    pub(crate) verify: Option<Instruction>,
    pub(crate) snapshots: Vec<Instruction>,
    pub(crate) checks: Vec<Instruction>,
}

pub(crate) struct OnchainInputs<'o, 'a> {
    pub(crate) recipe: &'o Recipe<'a>,
    pub(crate) intent: &'o [u8],
    pub(crate) built: &'o Built,
    pub(crate) extra_accounts: &'o [Address],
    /// The accounts that the segment can change, and each one's state before the segment. An
    /// account that the built instructions name readonly is here when an earlier instruction makes
    /// it writable.
    pub(crate) observed: &'o [Address],
    pub(crate) before: &'o [Account],
    pub(crate) rent_cap: u64,
    pub(crate) expires_at: u64,
    pub(crate) flow: &'o [u8],
    /// The segment's position in the plan, which names its Lighthouse memory.
    pub(crate) memory_id: u8,
    /// The stated intent's build, which `verify_intent` passes to the builder.
    pub(crate) stated_build: Option<&'o [u8]>,
    /// The step intents of a stated flow, whose approval `verify_intent` checks.
    pub(crate) stated_steps: &'o [Vec<u8>],
    /// The accounts that a later segment writes.
    pub(crate) written_later: &'o [Address],
}

impl OnchainInputs<'_, '_> {
    pub(crate) fn checks(&self) -> Result<OnchainChecks, PlanError> {
        let options = self.recipe.intent().options()?;
        let fee_payer = self.recipe.payers().fee;
        let changeable = |meta: &AccountMeta| match self.observed.contains(&meta.address) {
            true => meta.role.union(sdp_intents_spec::AccountRole::Writable),
            false => meta.role,
        };
        let named = self.built.instructions.iter().flat_map(|instruction| {
            instruction
                .accounts
                .iter()
                .map(|meta| sdp_intents_lighthouse::Meta { address: meta.address, role: changeable(meta) })
        });
        let named: Vec<_> = named.collect();
        let guarded = if options.assertions { guarded_addresses(named.iter().copied(), fee_payer) } else { Vec::new() };
        let signers = span_signers(named, fee_payer);

        let assertions = if options.assertions { self.assertions(&guarded, &signers)? } else { Default::default() };
        let counts = SegmentCounts {
            snapshots: count(assertions.snapshots.len())?,
            built: count(self.built.instructions.len())?,
            checks: count(assertions.checks.len())?,
        };
        let verify = options.verify_intent.then(|| self.verify_instruction(&guarded, counts)).transpose()?;

        Ok(OnchainChecks {
            verify,
            snapshots: assertions.snapshots.iter().map(lighthouse_instruction).collect(),
            checks: assertions.checks.iter().map(lighthouse_instruction).collect(),
        })
    }

    /// A builder's roles come from its instructions, and a static recipe has none. The intent goes
    /// onchain with its private inputs blanked.
    fn verify_instruction(&self, guarded: &[Address], counts: SegmentCounts) -> Result<Instruction, PlanError> {
        let builder_roles = match self.recipe.implementation().recipe()? {
            RecipeKind::Program | RecipeKind::Remote | RecipeKind::Shielded => self.built.roles(),
            RecipeKind::Static
            | RecipeKind::RemoteTransaction
            | RecipeKind::Flow
            | RecipeKind::Read
            | RecipeKind::RemoteOutputs => Vec::new(),
        };
        let bumps = self.recipe.bumps()?;
        let mut onchain_intent = self.intent.to_vec();
        blank_private_inputs(&mut onchain_intent, self.recipe.interface(), self.recipe.implementation())?;
        let verify = VerifyIntent {
            intent: &onchain_intent,
            extra_accounts: self.extra_accounts,
            builder_roles,
            outputs: &self.built.outputs,
            bumps: bumps.as_slice(),
            builder_bumps: &self.built.builder_bumps,
            rent_cap: self.rent_cap,
            expires_at: self.expires_at,
            flow: self.flow,
            guarded,
            written_later: self.written_later,
            counts,
            witnesses: &self.built.witnesses,
            stated_build: self.stated_build.unwrap_or_default(),
            stated_steps: self.stated_steps,
        };

        verify.instruction(self.recipe)
    }

    fn assertions(
        &self,
        guarded: &[Address],
        signers: &[Address],
    ) -> Result<sdp_intents_lighthouse::Assertions, PlanError> {
        let accounts = guarded
            .iter()
            .map(|address| {
                let position = self.observed.iter().position(|observed| observed == address);
                let before = position.and_then(|position| self.before.get(position)).ok_or(PlanError::Unresolved)?;

                Ok(GuardedAccount {
                    address: *address,
                    owner: before.owner,
                    lamports: before.lamports,
                    data: &before.data,
                })
            })
            .collect::<Result<Vec<_>, PlanError>>()?;
        let memory = Memory::find(self.recipe.payers().fee, self.memory_id).ok_or(PlanError::NoMemoryAddress)?;
        let guard = Guard {
            recipe: self.recipe,
            outputs: &self.built.outputs,
            accounts: &accounts,
            rent_cap: self.rent_cap,
            memory,
            signers,
        };

        guard.assertions().map_err(PlanError::Guard)
    }
}

fn count(len: usize) -> Result<u8, PlanError> {
    u8::try_from(len).map_err(|_| PlanError::DoesNotFit { limit: crate::Limit::Instructions, used: len, max: 255 })
}

fn lighthouse_instruction(instruction: &LighthouseInstruction) -> Instruction {
    Instruction {
        program: LIGHTHOUSE_PROGRAM,
        accounts: instruction
            .accounts()
            .iter()
            .map(|meta| AccountMeta { address: meta.address, role: meta.role })
            .collect(),
        data: instruction.data().to_vec(),
    }
}
