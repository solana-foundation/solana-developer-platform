use sdp_intents_engine::Chain;
use sdp_intents_spec::Address;

use crate::labels::{book_names, planned_labels};
use crate::onchain::PLACEHOLDER_RENT_CAP;
use crate::plan::{message_part, signatures, Built};
use crate::remote::{self};
use crate::stated::{stated_message, StatedMessage};
use crate::witness::{WitnessPlanner, WitnessStep};
use crate::{Account, FixedMessage, PlanError, Simulation, Transaction};
use sdp_intents_render::{intent_outputs, Column, Name, Values};

use super::result::snapshot_of;
use super::{Checking, Earlier, SegmentPlanner, SegmentStep, State, Witnessing};
impl<'a> SegmentPlanner<'a> {
    /// Renders what needs account data, then simulates the segment after the earlier segments. The
    /// fee payer and the segment's writable accounts are snapshot first, because only they can
    /// change.
    pub(super) fn simulate_segment<C: Chain>(
        &mut self,
        built: Built,
        earlier: &Earlier<'_, C>,
    ) -> Result<SegmentStep, PlanError> {
        if built.instructions.is_empty() {
            return Err(PlanError::NoInstructions);
        }

        // Every message of the segment, nested ones included, reads the signer's book.
        if let Some(book) = self.labels.filter(|book| earlier.chain.account(book).is_none()) {
            self.state = State::Built(Box::new(built));
            return Ok(SegmentStep::Fetch(vec![book]));
        }

        let expected = intent_outputs(&self.recipe, &built.outputs)?;
        let payers = self.recipe.payers();
        let signers: Vec<Address> =
            remote::signer_inputs(&self.recipe)?.into_iter().chain([*payers.fee, *payers.rent]).collect();
        let book = book_names(earlier.chain, self.labels.as_ref(), &signers)?;
        let names: Vec<Name> = book.iter().cloned().chain(self.names(earlier.chain)?).collect();

        if expected.len() != self.witnesses.len() {
            return Err(PlanError::WitnessCount { outputs: expected.len(), witnesses: self.witnesses.len() });
        }

        if let Some((witness, output)) = self.witnesses.iter().zip(&expected).nth(built.witnesses.len()) {
            let current = WitnessPlanner::new(witness, *output, names)?;

            return self.plan_witness(Witnessing { built, current }, earlier);
        }

        let stated_intent = match stated_message(&self.recipe, self.stated_build.as_deref(), earlier.chain, &names)? {
            StatedMessage::Missing(addresses) => {
                self.state = State::Built(Box::new(built));

                return Ok(SegmentStep::Fetch(addresses));
            }
            StatedMessage::Rendered(message) => message,
        };

        self.simulate_built(built, earlier, MessageNames { book, names, stated_intent })
    }

    fn simulate_built<C: Chain>(
        &mut self,
        built: Built,
        earlier: &Earlier<'_, C>,
        rendered: MessageNames,
    ) -> Result<SegmentStep, PlanError> {
        let MessageNames { book, names, stated_intent } = rendered;

        let fee_payer = *self.recipe.payers().fee;
        let segment = Transaction::unbudgeted(fee_payer, built.instructions.clone());
        let observe = segment.changeable_after(earlier.instructions, &self.written_later);
        let intents: Vec<String> = built.witnesses.iter().map(|witness| witness.message.clone()).collect();
        let values = Values {
            recipe: &self.recipe,
            chain: earlier.chain,
            outputs: &built.outputs,
            intents: &intents,
            stated_intent: stated_intent.as_deref(),
            names: &names,
            unbound: 0,
        };

        let message_accounts = values.message_accounts()?;
        let missing = observe.iter().chain(&message_accounts).fold(Vec::new(), |mut missing, address| {
            if earlier.chain.account(address).is_none() && !missing.contains(address) {
                missing.push(*address);
            }

            missing
        });

        if !missing.is_empty() {
            self.state = State::Built(Box::new(built));
            return Ok(SegmentStep::Fetch(missing));
        }

        let guarantees = values.guarantees()?;
        let message = message_part(&values)?;
        let display = values.render(self.recipe.interface().display()?, Column::Display)?;
        let signatures = signatures(&values, &segment, &built)?;
        let before: Vec<Account> = observe.iter().map(|address| snapshot_of(earlier.chain, address)).collect();
        let onchain = self.onchain_checks(&built, &observe, &before, PLACEHOLDER_RENT_CAP)?;

        let instructions = earlier
            .instructions
            .iter()
            .chain(&onchain.verify)
            .chain(&onchain.snapshots)
            .chain(&built.instructions)
            .chain(&onchain.checks);
        let transaction = match &built.frozen {
            Some(frozen) => frozen.transaction.clone(),
            None => self.transaction(instructions),
        };

        let fixed = built
            .frozen
            .as_ref()
            .map(|frozen| FixedMessage { bytes: frozen.message.clone(), lookup_tables: frozen.lookup_tables.clone() });
        transaction.check_fit()?;

        let labels = planned_labels(self.labels.as_ref(), &book, &message.text());
        let message_accounts = message_accounts.into_iter().chain(labels.as_ref().map(|labels| labels.book)).collect();
        let checking = Checking {
            estimated_fee: transaction.fee(),
            earlier_fee: earlier.fee,
            built,
            observe: observe.clone(),
            before,
            guarantees,
            message,
            message_accounts,
            labels,
            display,
            signatures,
        };

        self.state = State::AwaitingChecks(Box::new(checking));

        Ok(SegmentStep::Simulate(Simulation { transaction, observe, fixed, state: earlier.state.to_vec() }))
    }

    pub(super) fn plan_witness<C: Chain>(
        &mut self,
        mut witnessing: Witnessing<'a>,
        earlier: &Earlier<'_, C>,
    ) -> Result<SegmentStep, PlanError> {
        let step = match witnessing.current.next(earlier, self.funder, self.scratch)? {
            WitnessStep::Fetch(addresses) => SegmentStep::Fetch(addresses),
            WitnessStep::Simulate(simulation) => SegmentStep::Simulate(simulation),
            WitnessStep::Planned(planned) => {
                witnessing.built.witnesses.push(planned);

                return self.simulate_segment(witnessing.built, earlier);
            }
        };

        self.state = State::Witnessing(Box::new(witnessing));

        Ok(step)
    }
}

struct MessageNames {
    book: Vec<Name>,
    names: Vec<Name>,
    stated_intent: Option<String>,
}
