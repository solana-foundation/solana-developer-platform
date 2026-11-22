use sdp_intents_compiler::{Catalog, CompiledIntent};
use sdp_intents_planner::{IntentDocuments, Payers, PlanRequest, Witness};
use sdp_intents_spec::Address;

use crate::ORGANIZATIONS;
/// The three documents of one intent, compiled, and the account that pays for its plan.
pub struct Documents {
    pub interface: Vec<u8>,
    pub implementation: Vec<u8>,
    pub intent: Vec<u8>,
    pub fee_payer: Address,
}

impl Documents {
    /// Compiles the interfaces, then the implementations, then the intent, as `sdp-intents prepare`
    /// does. The error is the rendered findings.
    pub fn compile(
        interfaces: &[&str],
        implementations: &[&str],
        intent: &str,
        fee_payer: &solana_address::Address,
    ) -> Result<Self, String> {
        let mut catalog = ORGANIZATIONS.iter().try_fold(Catalog::default(), |catalog, name| {
            sdp_intents_registry_client::organization_address(name)
                .map(|publisher| catalog.with_publisher(name, publisher))
                .map_err(|error| error.to_string())
        })?;

        for text in interfaces {
            catalog.compile_interface(text).map_err(|report| report.render("interface.json", text))?;
        }

        for text in implementations {
            catalog.compile_implementation(text).map_err(|report| report.render("implementation.json", text))?;
        }

        let compiled = catalog.compile_intent(intent).map_err(|report| report.render("intent.json", intent))?;

        Ok(Self::from_compiled(compiled, fee_payer))
    }

    /// The documents of `compiled`. `fee_payer` pays the fee and the rent of the plan.
    pub fn from_compiled(compiled: CompiledIntent<'_>, fee_payer: &solana_address::Address) -> Self {
        Self {
            interface: compiled.interface.bytes.clone(),
            implementation: compiled.implementation.bytes.clone(),
            intent: compiled.bytes,
            fee_payer: Address(fee_payer.to_bytes()),
        }
    }

    /// A plan of this intent alone. The fee payer pays the fee and the rent, with no priority fee.
    pub fn request(&self) -> PlanRequest<'_> {
        PlanRequest {
            intents: vec![self.as_intent()],
            payers: Payers { fee: &self.fee_payer, rent: &self.fee_payer },
            priority_fee_lamports: 0,
            valid_for_seconds: sdp_intents_compiler::DEFAULT_VALID_FOR_SECONDS,
            flow: None,
            labels: None,
        }
    }

    pub fn as_intent(&self) -> IntentDocuments<'_> {
        IntentDocuments {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            witnesses: &[],
            stated_steps: &[],
        }
    }
}

impl Documents {
    /// This intent as the witness of another intent's output, with `rent_payer` paying its rent.
    pub fn as_witness(&self, rent_payer: Address) -> Witness<'_> {
        Witness {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            rent_payer,
            steps: &[],
        }
    }
}
