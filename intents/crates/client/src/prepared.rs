use solana_hash::Hash;

use sdp_intents_compiler::CompiledPlan;
use sdp_intents_planner::{IntentDocuments, Payers, Plan, PlanError, PlanRequest};

use crate::{ClientError, MessageVersion, WireMessage};
/// A plan, with its transaction compiled for the signers when the request asks for one.
#[derive(Clone, Debug)]
pub struct Prepared {
    pub plan: Plan,
    /// `None` when the request asks for the instructions only, and the caller compiles them.
    pub compiled: Option<Compiled>,
}

#[derive(Clone, Debug)]
pub struct Compiled {
    /// A v1 message with a recent `confirmed` blockhash, or a provider's message as it signed it.
    pub message: WireMessage,
    /// The last block height at which the message can land. A provider's transaction has its own
    /// blockhash, whose height the plan does not know.
    pub last_valid_block_height: Option<u64>,
}

/// The plan with its v1 message compiled at `blockhash`, or `DoesNotFit` when the signed
/// transaction is over its version's limit. A provider's transaction keeps its own message.
pub fn prepared(plan: Plan, blockhash: Hash, last_valid_block_height: u64) -> Result<Prepared, ClientError> {
    let compiled = match &plan.frozen {
        Some(frozen) => Compiled { message: WireMessage::parse(&frozen.message)?, last_valid_block_height: None },
        None => Compiled {
            message: WireMessage::compile(&plan.transaction, blockhash, MessageVersion::V1, &[])?,
            last_valid_block_height: Some(last_valid_block_height),
        },
    };
    compiled.message.check_size()?;

    Ok(Prepared { plan, compiled: Some(compiled) })
}

/// The plan with no message. A provider signed every byte of its message, so its plan has no
/// instructions to give.
pub fn instructions_only(plan: Plan) -> Result<Prepared, ClientError> {
    if plan.frozen.is_some() {
        return Err(PlanError::RemoteTransaction(
            "a provider's signed transaction has no instructions to give; ask for `output: transaction`",
        )
        .into());
    }

    Ok(Prepared { plan, compiled: None })
}

/// The planner's request for a compiled plan request.
pub fn plan_request<'a>(request: &'a CompiledPlan<'_>) -> PlanRequest<'a> {
    PlanRequest {
        intents: request
            .intents
            .iter()
            .map(|intent| IntentDocuments {
                interface: &intent.interface.bytes,
                implementation: &intent.implementation.bytes,
                intent: &intent.bytes,
                witnesses: &[],
                stated_steps: &[],
            })
            .collect(),
        payers: Payers { fee: &request.payers.fee, rent: &request.payers.rent },
        priority_fee_lamports: request.priority_fee_lamports,
        valid_for_seconds: request.valid_for_seconds,
        flow: None,
        labels: request.labels,
    }
}
