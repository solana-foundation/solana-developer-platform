use sdp_intents_engine::{Chain, NoAccounts, Recipe};
use sdp_intents_spec::{Address, RecipeKind};

use crate::onchain::{OnchainChecks, OnchainInputs};
use crate::plan::{Built, PlannedIntent};
use crate::remote::{self};
use crate::verify::{Snapshot, Verification};
use crate::{Account, Instruction, PlanError, SimulationResult, Transaction};
use sdp_intents_render::{MessagePart, Name, Values};

use super::{Checking, Segment, SegmentPlanner, State};
impl<'a> SegmentPlanner<'a> {
    /// Checks the postconditions and the payer rules, then builds the onchain checks with the rent
    /// cap that the simulation measures.
    pub(super) fn checked(&mut self, checking: Checking, result: SimulationResult) -> Result<(), PlanError> {
        let snapshots = snapshots(&checking, &result)?;
        let fee = result.fee.unwrap_or(checking.estimated_fee);
        let verification = Verification::new(
            &self.recipe,
            &checking.built.outputs,
            &snapshots,
            &checking.built.instructions,
            fee.saturating_sub(checking.earlier_fee),
        )?;

        verification.check(&checking.guarantees)?;
        check_provider_signers(&self.recipe, &checking.built, &snapshots)?;

        let rent_cap = verification.rent_cap();
        let message = checking.message.clone().with_rent_cap(rent_cap);
        let onchain = self.onchain_checks(&checking.built, &checking.observe, &checking.before, rent_cap)?;

        self.state = State::Planned(Box::new(self.segment(checking, onchain, message, result)?));

        Ok(())
    }

    pub(super) fn onchain_checks(
        &self,
        built: &Built,
        observed: &[Address],
        before: &[Account],
        rent_cap: u64,
    ) -> Result<OnchainChecks, PlanError> {
        let options = self.recipe.intent().options()?;

        if !options.verify_intent && !options.assertions {
            return Ok(OnchainChecks::default());
        }

        let inputs = OnchainInputs {
            recipe: &self.recipe,
            intent: self.intent,
            built,
            extra_accounts: &self.extra_accounts,
            observed,
            before,
            rent_cap,
            expires_at: self.expires_at,
            flow: &self.flow,
            memory_id: self.memory_id,
            stated_build: self.stated_build.as_deref(),
            stated_steps: self.stated_steps,
            written_later: &self.written_later,
        };

        inputs.checks()
    }

    pub(super) fn segment(
        &self,
        checking: Checking,
        onchain: OnchainChecks,
        message: MessagePart,
        result: SimulationResult,
    ) -> Result<Segment, PlanError> {
        Ok(Segment {
            message,
            intent: PlannedIntent {
                intent: self.intent.to_vec(),
                text: checking.message.text(),
                message_accounts: checking.message_accounts,
                input_accounts: crate::input_accounts::input_accounts(&self.recipe)?,
                display: checking.display,
                digests: self.digests,
                builder: self.builder(),
                outputs: checking.built.outputs,
                builder_simulations: self.builder_simulations,
                verify: None,
                span: 0..0,
                labels: checking.labels,
            },
            onchain,
            frozen: checking.built.frozen,
            built: checking.built.instructions,
            signatures: checking.signatures,
            observed: checking.observe,
            after: result.accounts,
            fee: result.fee.unwrap_or(checking.estimated_fee),
            units_consumed: result.units_consumed.ok_or(PlanError::NoUnits)?,
            units_by_instruction: crate::simulation::units_by_instruction(&result.logs),
            loaded_accounts_data_size: result.loaded_accounts_data_size,
        })
    }

    pub(super) fn transaction<'i>(&self, instructions: impl Iterator<Item = &'i Instruction>) -> Transaction {
        Transaction {
            priority_fee_lamports: self.priority_fee_lamports,
            ..Transaction::unbudgeted(*self.recipe.payers().fee, instructions.cloned().collect())
        }
    }

    /// The payers, each account of the implementation that resolved, the mints and organizations that the
    /// message reads, the segment's Lighthouse memory, and the clock, which every simulation reads.
    pub(super) fn known_accounts(&self) -> Result<Vec<Address>, PlanError> {
        let payers = self.recipe.payers();
        let resolved = self.recipe.resolved_addresses().copied();
        let values = Values::new(&self.recipe, &NoAccounts);
        let memory = sdp_intents_lighthouse::Memory::find(payers.fee, self.memory_id).map(|memory| memory.address);

        Ok([*payers.fee, *payers.rent]
            .into_iter()
            .chain(resolved)
            .chain(values.input_mints()?)
            .chain(values.publishers())
            .chain(memory)
            .chain([crate::programs::CLOCK_SYSVAR])
            .chain(self.labels)
            .collect())
    }

    /// The genesis hash of the implementation's cluster.
    pub(crate) fn cluster(&self) -> &Address {
        self.recipe.implementation().cluster()
    }

    /// The implementation's names (`sdp_intents_render::Name`). They apply to the segment's message
    /// and to each nested message.
    pub(super) fn names<C: Chain>(&self, chain: &C) -> Result<Vec<Name>, PlanError> {
        let values = Values::new(&self.recipe, chain);

        Ok(values.own_names()?)
    }

    /// The caller or an endpoint answers this recipe while it plans.
    pub(crate) fn is_answered(&self) -> Result<bool, PlanError> {
        Ok(matches!(
            self.recipe.implementation().recipe()?,
            RecipeKind::Remote | RecipeKind::RemoteTransaction | RecipeKind::Shielded
        ))
    }

    pub(crate) fn is_shielded(&self) -> Result<bool, PlanError> {
        Ok(self.recipe.implementation().recipe()? == RecipeKind::Shielded)
    }
}
pub(super) fn snapshot_of<C: Chain>(chain: &C, address: &Address) -> Account {
    chain.account(address).map(Account::from).unwrap_or_default()
}

/// Each observed account before the simulation and after it.
/// Each account that a provider signed for is one that the implementation lists, or one that the
/// transaction creates, which holds nothing before it.
pub(super) fn check_provider_signers(
    recipe: &Recipe<'_>,
    built: &Built,
    snapshots: &[Snapshot],
) -> Result<(), PlanError> {
    if built.frozen.is_none() {
        return Ok(());
    }

    let listed = remote::implementation_signers(recipe)?;
    let created = |address: &Address| {
        snapshots.iter().any(|snapshot| {
            snapshot.address == *address && snapshot.before.lamports == 0 && snapshot.after.lamports > 0
        })
    };

    match built.signers.iter().find(|signer| !listed.contains(signer) && !created(signer)) {
        Some(signer) => Err(PlanError::ProviderSigner(*signer)),
        None => Ok(()),
    }
}

pub(super) fn snapshots(checking: &Checking, result: &SimulationResult) -> Result<Vec<Snapshot>, PlanError> {
    if let Some(error) = &result.error {
        return Err(PlanError::Simulation { error: error.clone(), logs: result.logs.clone() });
    }

    if result.accounts.len() != checking.observe.len() {
        return Err(PlanError::NoAccounts);
    }

    Ok(checking
        .observe
        .iter()
        .zip(&checking.before)
        .zip(&result.accounts)
        .map(|((address, before), after)| Snapshot {
            address: *address,
            before: before.clone(),
            after: after.clone().unwrap_or_default(),
        })
        .collect())
}
