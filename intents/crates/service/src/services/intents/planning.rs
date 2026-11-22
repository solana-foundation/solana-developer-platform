use super::{
    build,
    flow::{Bindings, StepIntent, Steps},
    progress::{Expiry, PlannedStep, Progress, TextStep, UnsignedText},
    sign, sign_step, text_step, Built, PlanTarget,
};
use crate::{
    planning::{Prepared, StepContext, StepInput},
    wallets::Execution,
    Service, ServiceError,
};
use serde_json::Value;

/// The steps from `position` that `names` name, as one plan request.
pub(super) fn plan_target<'n>(
    steps: &Steps,
    progress: &Progress,
    position: usize,
    names: &'n [String],
) -> Result<PlanTarget<'n>, ServiceError> {
    let position_byte =
        u8::try_from(position).map_err(|_| ServiceError::refused("flow", "a flow holds at most 127 steps"))?;
    let (request, outer) = match steps {
        Steps::Single => (progress.request.clone(), None),
        Steps::Flow(flow) => {
            let packed: Vec<&StepIntent> =
                flow.steps.iter().skip(position).take(names.len()).map(|step| &step.intent).collect();
            let bindings = Bindings { progress };

            (bindings.steps_request(&packed)?, Some(bindings.pinned_request()))
        }
    };

    Ok(PlanTarget { request, outer, position: position_byte, recovery: false, names })
}

/// The `sign` of a step or a recovery, or the `build` that the caller's wallet answers before it
/// can plan.
pub(super) async fn plan_intent(
    service: &Service,
    progress: &mut Progress,
    target: PlanTarget<'_>,
    built: Option<Built>,
    tamper: bool,
) -> Result<Value, ServiceError> {
    let PlanTarget { request, outer, position, recovery, names } = target;
    let name = names.first().map(String::as_str).unwrap_or_default();
    let flow = outer.as_ref().map(|request| crate::planning::FlowRequest { request, step: position, recovery });
    let (built, nullifier_accounts) = match built {
        Some(Built { answer, nullifier_accounts }) => (Some(answer), nullifier_accounts),
        None => (None, Vec::new()),
    };
    let signer = progress.signer.clone();
    let context = StepContext { service, tamper, signer: signer.as_ref() };
    let prepared = match context.prepare(StepInput { request: &request, flow, built }).await? {
        Prepared::Step(prepared) => prepared,
        Prepared::Build(spend) => return Ok(build(name, &spend)),
        Prepared::Text(text) => {
            let step = text_step(text.step, names);
            let text = TextStep { step: step.clone(), ..text };
            progress.step(name).plan.nullifier_accounts = nullifier_accounts;
            names.iter().for_each(|packed| progress.step(packed).text = Some(text.clone()));

            return Ok(sign(step));
        }
    };
    let step = sign_step(prepared.json, names);
    let planned = PlannedStep {
        step: step.clone(),
        expires: prepared.facts.last_valid_block_height.map(|block_height| Expiry { block_height }),
        signatures: Vec::new(),
    };

    progress.step(name).plan.nullifier_accounts = nullifier_accounts;
    names.iter().for_each(|packed| progress.step(packed).planned = Some(planned.clone()));

    Ok(sign(step))
}

/// The transaction that runs a bunker's text, once its owner signed it. The fee payer of the
/// request signs and sends it, as any step's.
pub(super) async fn signed_text(
    service: &Service,
    progress: &mut Progress,
    unsigned: UnsignedText,
    signature: &str,
) -> Result<Value, ServiceError> {
    let fee_payer = progress
        .request
        .payers
        .as_ref()
        .and_then(|payers| payers.fee.clone())
        .ok_or_else(|| ServiceError::invalid_request("the request has no fee payer"))?;
    let owner = progress
        .signer
        .as_ref()
        .ok_or_else(|| ServiceError::invalid_request("the text has no resolved wallet"))?
        .owner();
    let signed = crate::bunker::signed_step(service, &unsigned.text, owner, signature, &fee_payer).await?;
    let step = sign_step(signed.json, &unsigned.steps);
    let signatures = match progress.execution {
        Execution::Wallet => Vec::new(),
        Execution::Relay { .. } => {
            let message = step
                .pointer("/transaction/messageBytes")
                .and_then(Value::as_str)
                .ok_or_else(|| ServiceError::invalid_request("the signed step holds no transaction"))?;
            vec![crate::kora::submit(service, message).await?]
        }
    };
    let planned = PlannedStep {
        step: step.clone(),
        expires: Some(Expiry { block_height: signed.last_valid_block_height }),
        signatures,
    };

    unsigned.steps.iter().for_each(|name| {
        let record = progress.step(name);
        record.text = None;
        record.planned = Some(planned.clone());
    });

    Ok(step)
}
