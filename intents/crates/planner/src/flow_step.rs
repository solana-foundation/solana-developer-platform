//! A plan of steps of a flow (`DESIGN.md`, 4.19). Each step's `verify_intent` carries the step's
//! position and the flow's own intent, so the message can name the flow, and the signer's verifier
//! checks that the step is the one that the flow names, with the inputs that the flow binds. The
//! flow's intent holds only the inputs that the step shows, and the rest are blanked. A plan packs
//! consecutive steps, one segment each, when they fit one transaction.

use sdp_intents_engine::{blank_flow_intent, Chain, Payers, Recipe};
use sdp_intents_spec::{
    check_step_binding, Address, BindingError, Implementation, Intent, Interface, StepBinding, Submitter, RECOVERY_BIT,
};

use crate::PlanError;
use sdp_intents_render::{printable, Column, Values};

/// The flow that a plan's steps belong to: the flow's interface and implementation, the flow's own
/// intent, and the position of the plan's first step, from zero.
#[derive(Clone, Copy, Debug)]
pub struct FlowStep<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    pub step: u8,
    /// The plan is the recovery that the step names.
    pub recovery: bool,
}

/// What the message says of the flow: `step <i> of <n>`, or `steps <i>-<j> of <n>`, the flow's id
/// and outcome, how many steps its signer approves, and how it recovers when it stops after a step.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FlowPart {
    pub(crate) step: u8,
    /// The position of the plan's last step, which is `step` unless the plan packs several.
    pub(crate) last: u8,
    pub(crate) recovery: bool,
    pub(crate) steps: usize,
    pub(crate) id: String,
    pub(crate) outcome: String,
    pub(crate) approvals: usize,
    pub(crate) stops: Vec<StoppingPoint>,
}

/// A step after which the flow can stop, and the implementation that recovers it, as the flow
/// names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoppingPoint {
    pub(crate) after: usize,
    pub(crate) recover: String,
}

impl FlowPart {
    /// The flow identity, outcome, approval count, and recovery instructions occupy separate lines.
    pub(crate) fn text(&self) -> String {
        let approvals = match self.approvals {
            1 => "\nApprovals: 1".to_owned(),
            count => format!("\nApprovals: {count}"),
        };
        let stops: String = self
            .stops
            .iter()
            .map(|stop| format!("\nIf it stops after step {}: recover with {}", stop.after, stop.recover))
            .collect();

        format!("Flow: {}\n{}{approvals}{stops}", self.id, self.outcome)
    }
}

/// The flow part, or the accounts that rendering it still needs.
#[derive(Debug)]
pub(crate) enum FlowRender {
    Missing(Vec<Address>),
    Rendered(FlowPart),
}

impl<'a> FlowStep<'a> {
    /// The step `offset` places after this one, in a plan that packs consecutive steps.
    pub(crate) fn at(&self, offset: u8) -> Result<Self, PlanError> {
        let step = self.step.checked_add(offset).filter(|step| step & RECOVERY_BIT == 0);

        match (step, self.recovery && offset > 0) {
            (Some(step), false) => Ok(Self { step, ..*self }),
            _ => Err(PlanError::NotTheFlowStep(self.step)),
        }
    }

    /// `verify_intent` carries the step's position, marked when the plan is its recovery, then the
    /// flow's intent with each input that the step does not show blanked. `step_private` holds the
    /// step's own private inputs.
    pub(crate) fn data(&self, step_private: u64) -> Result<Vec<u8>, PlanError> {
        let mut intent = self.intent.to_vec();
        blank_flow_intent(
            &mut intent,
            &Interface::parse(self.interface)?,
            &Implementation::parse(self.implementation)?,
            self.step,
            self.recovery,
            step_private,
        )?;

        Ok([&[self.position()][..], &intent].concat())
    }

    /// The first byte of the flow context: the step's position, marked when the plan is its recovery.
    pub(crate) fn position(&self) -> u8 {
        if self.recovery {
            self.step | RECOVERY_BIT
        } else {
            self.step
        }
    }

    /// The flow context that `verify_intent` carries, read back.
    pub(crate) fn of_data(interface: &'a [u8], implementation: &'a [u8], data: &'a [u8]) -> Option<Self> {
        let (&position, intent) = data.split_first()?;

        Some(Self {
            interface,
            implementation,
            intent,
            step: position & !RECOVERY_BIT,
            recovery: position & RECOVERY_BIT != 0,
        })
    }

    /// The step is the flow's step at its position, with the inputs that the flow binds.
    pub(crate) fn check_binding(&self, step: &Intent<'_>, payers: Payers<'_>) -> Result<(), PlanError> {
        let binding = StepBinding {
            flow: Implementation::parse(self.implementation)?,
            flow_intent: Intent::parse(self.intent)?,
            step: self.step,
            recovery: self.recovery,
            fee_payer: payers.fee,
            rent_payer: payers.rent,
            blanked: 0,
        };

        check_step_binding(&binding, step).map_err(|error| match error {
            BindingError::Spec(error) => PlanError::Spec(error),
            BindingError::NotTheStep => PlanError::NotTheFlowStep(self.step),
        })
    }

    /// Renders the flow's outcome from the flow's documents and intent, for a plan of `count` steps.
    /// `step_private` holds the private inputs of each of the plan's steps, in order. A flow input
    /// that none of them shows is blanked in every `verify_intent`, so it prints as unbound, never
    /// as the value of an intent that the signer did not check (F47).
    pub(crate) fn render<C: Chain>(
        &self,
        payers: Payers<'_>,
        chain: &C,
        step_private: &[u64],
    ) -> Result<FlowRender, PlanError> {
        let count = u8::try_from(step_private.len()).map_err(|_| PlanError::NotTheFlowStep(self.step))?;
        let last = self.at(count.saturating_sub(1))?.step;
        let recipe = Recipe::parse(self.interface, self.implementation, self.intent, payers)?;
        let shown = (0u8..).zip(step_private).try_fold(0u64, |shown, (offset, private)| {
            let position = self.step.checked_add(offset).ok_or(PlanError::NotTheFlowStep(self.step))?;

            Ok::<u64, PlanError>(shown | recipe.implementation().shown_flow_inputs(position, self.recovery, *private)?)
        })?;
        let values = Values { unbound: !shown, ..Values::new(&recipe, chain) };
        let recover_publishers = recipe
            .implementation()
            .steps()?
            .iter()
            .filter(|step| !step.recover_implementation.is_empty())
            .map(|step| step.recover_implementation.id.publisher);
        let missing: Vec<Address> = values
            .message_accounts()?
            .into_iter()
            .chain(recover_publishers)
            .filter(|address| chain.account(address).is_none())
            .collect();

        if !missing.is_empty() {
            return Ok(FlowRender::Missing(missing));
        }

        let implementation = recipe.implementation();
        let id = implementation.id();
        let steps = implementation.steps()?;
        let approvals = steps.iter().filter(|step| step.submitter == u8::from(Submitter::Signer)).count();
        let stops = (1usize..)
            .zip(steps)
            .filter(|(_, step)| !step.recover_implementation.is_empty())
            .map(|(after, step)| {
                let recover = &step.recover_implementation;
                let id = format!(
                    "{}/{}@^{}",
                    crate::plan::organization(values.chain, &recover.id.publisher)?,
                    printable(implementation.text(recover.name)?)?,
                    recover.id.version.major.get()
                );

                Ok(StoppingPoint { after, recover: id })
            })
            .collect::<Result<Vec<_>, PlanError>>()?;

        Ok(FlowRender::Rendered(FlowPart {
            step: self.step,
            last,
            recovery: self.recovery,
            steps: steps.len(),
            id: format!(
                "{}/{}@{}",
                crate::plan::organization(values.chain, &id.publisher)?,
                printable(implementation.name()?)?,
                id.version
            ),
            outcome: values.render(implementation.message()?, Column::Message)?,
            approvals,
            stops,
        }))
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_compiler::Catalog;

    use super::*;
    use crate::test_support::{account, organization_address, PAYER};

    const DEFINITIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions/solana.org");
    const FROM: &str = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const TO: &str = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

    /// Version 1.0.0 of document `name` of `kind`, whose folders are the parts of its name.
    fn read(kind: &str, name: &str) -> String {
        std::fs::read_to_string(format!("{DEFINITIONS}/{kind}/{}.json", name.replace('.', "/"))).unwrap()
    }

    /// The `privacyRings.token.transfer.shieldFirst` flow and its documents, compiled.
    fn catalog() -> Catalog {
        let mut catalog = Catalog::default().with_publisher("solana.org", organization_address());
        catalog.compile_circuit(&read("circuits", "privacyRings.confidential")).unwrap();
        for interface in ["token.transfer", "private.shield", "private.unshield"] {
            catalog.compile_interface(&read("interfaces", interface)).unwrap();
        }
        for implementation in [
            "privacyRings.private.shield",
            "privacyRings.token.transfer",
            "privacyRings.private.unshield",
            "privacyRings.token.transfer.shieldFirst",
        ] {
            catalog.compile_implementation(&read("implementations", implementation)).unwrap();
        }

        catalog
    }

    fn intent(catalog: &Catalog, interface: &str, implementation: &str, inputs: &str) -> Vec<u8> {
        let text = format!(
            r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/{interface}@^1",
                "implementation": "solana.org/{implementation}@^1", "inputs": {inputs} }}"#
        );

        catalog.compile_intent(&text).unwrap().bytes
    }

    #[test]
    fn a_step_and_its_recovery_bind_to_the_flow_only_as_the_flow_binds_them() {
        let catalog = catalog();
        let flow_intent = intent(
            &catalog,
            "token.transfer",
            "privacyRings.token.transfer.shieldFirst",
            &format!(
                r#"{{ "from": "{FROM}", "to": "{TO}", "mint": "11111111111111111111111111111111", "amount": "5" }}"#
            ),
        );
        let shield = |amount: &str| {
            intent(
                &catalog,
                "private.shield",
                "privacyRings.private.shield",
                &format!(
                    r#"{{ "owner": "{FROM}", "mint": "11111111111111111111111111111111", "amount": "{amount}" }}"#
                ),
            )
        };
        let interface_bytes = catalog_bytes(&catalog, "token.transfer");
        let implementation_bytes = catalog_bytes(&catalog, "privacyRings.token.transfer.shieldFirst");
        let payer = account(PAYER);
        let payers = Payers { fee: &payer, rent: &payer };
        let step = |position, recovery| FlowStep {
            interface: &interface_bytes,
            implementation: &implementation_bytes,
            intent: &flow_intent,
            step: position,
            recovery,
        };

        let matching = shield("5");
        let other_amount = shield("6");
        assert_eq!(step(0, false).check_binding(&Intent::parse(&matching).unwrap(), payers), Ok(()));
        assert_eq!(
            step(0, false).check_binding(&Intent::parse(&other_amount).unwrap(), payers),
            Err(PlanError::NotTheFlowStep(0))
        );
        assert_eq!(
            step(1, false).check_binding(&Intent::parse(&matching).unwrap(), payers),
            Err(PlanError::NotTheFlowStep(1))
        );
    }

    /// Step 0 shields, so it blanks the recipient onchain. Its flow part prints the recipient as
    /// unbound, not as the value of a flow intent that the signer cannot check (F47). A plan of both
    /// steps binds the recipient, so it prints it.
    #[test]
    fn a_flow_part_prints_only_the_inputs_that_its_steps_bind() {
        let catalog = catalog();
        let flow_intent = intent(
            &catalog,
            "token.transfer",
            "privacyRings.token.transfer.shieldFirst",
            &format!(
                r#"{{ "from": "{FROM}", "to": "{TO}", "mint": "11111111111111111111111111111111", "amount": "5" }}"#
            ),
        );
        let interface_bytes = catalog_bytes(&catalog, "token.transfer");
        let implementation_bytes = catalog_bytes(&catalog, "privacyRings.token.transfer.shieldFirst");
        let transfer = catalog_bytes(&catalog, "privacyRings.token.transfer");
        let transfer_private = Implementation::parse(&transfer).unwrap().private_inputs().unwrap();
        let payer = account(PAYER);
        let payers = Payers { fee: &payer, rent: &payer };
        let flow = FlowStep {
            interface: &interface_bytes,
            implementation: &implementation_bytes,
            intent: &flow_intent,
            step: 0,
            recovery: false,
        };
        let outcome = |step_private: &[u64]| match flow.render(payers, &crate::test_support::chain(), step_private) {
            Ok(FlowRender::Rendered(part)) => part.outcome,
            other => panic!("the flow part does not render: {other:?}"),
        };

        let shield_only = outcome(&[0]);
        assert!(shield_only.contains(&format!("to {}", sdp_intents_render::UNBOUND)), "{shield_only}");
        assert!(!shield_only.contains(TO), "{shield_only}");
        assert!(outcome(&[0, transfer_private]).contains(TO));
    }

    /// The shield shows the sender, the mint and the amount. The transfer hides the mint and the
    /// amount, so it shows only the sender and the recipient.
    #[test]
    fn each_step_carries_only_the_flow_inputs_that_it_shows() {
        let catalog = catalog();
        let usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        let flow_intent = intent(
            &catalog,
            "token.transfer",
            "privacyRings.token.transfer.shieldFirst",
            &format!(r#"{{ "from": "{FROM}", "to": "{TO}", "mint": "{usdc}", "amount": "5" }}"#),
        );
        let interface_bytes = catalog_bytes(&catalog, "token.transfer");
        let implementation_bytes = catalog_bytes(&catalog, "privacyRings.token.transfer.shieldFirst");
        let transfer = catalog_bytes(&catalog, "privacyRings.token.transfer");
        let transfer_private = Implementation::parse(&transfer).unwrap().private_inputs().unwrap();
        let step = |position| FlowStep {
            interface: &interface_bytes,
            implementation: &implementation_bytes,
            intent: &flow_intent,
            step: position,
            recovery: false,
        };
        let carried = |data: Vec<u8>| -> Vec<Vec<u8>> {
            let intent = Intent::parse(&data[1..]).unwrap();

            (0..5).map(|input| intent.input(input).unwrap().to_vec()).collect()
        };

        let whole = carried([&[0][..], &flow_intent].concat());
        let [from, to, mint, amount, memo] = whole.as_slice() else { panic!("five inputs") };
        assert_eq!(memo, &[0]);

        assert_eq!(
            carried(step(0).data(0).unwrap()),
            [from.clone(), vec![0; 32], mint.clone(), amount.clone(), vec![0]]
        );
        assert_eq!(
            carried(step(1).data(transfer_private).unwrap()),
            [from.clone(), to.clone(), vec![0; 32], vec![0; 8], vec![0]]
        );
    }

    fn catalog_bytes(catalog: &Catalog, name: &str) -> Vec<u8> {
        catalog
            .interfaces()
            .map(|interface| (interface.id.name.clone(), interface.bytes.clone()))
            .chain(
                catalog
                    .implementations()
                    .map(|implementation| (implementation.id.name.clone(), implementation.bytes.clone())),
            )
            .find(|(found, _)| found == name)
            .map(|(_, bytes)| bytes)
            .unwrap()
    }
}
