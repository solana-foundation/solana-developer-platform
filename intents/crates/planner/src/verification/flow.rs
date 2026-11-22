use sdp_intents_engine::{Chain, Payers};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Intent};

use crate::flow_step::{FlowPart, FlowRender, FlowStep};

use super::decode::{document, WholeIntent};
use super::{DecodedVerify, VerifyError};
/// The flow that a transaction is a step of, as its `verify_intent` states it.
pub(super) enum FlowResolved {
    None,
    Missing(Vec<Address>),
    Part(FlowPart),
}

/// Every `verify_intent` names the same flow, and they are its consecutive steps, each with the
/// inputs that the flow binds. A recovery is the transaction's only intent. `step_intents` are the
/// steps' whole intents, once their documents are loaded. The flow renders from the one of `known`
/// that blanks to each step's onchain flow intent.
pub(super) fn resolve_flow<C: Chain>(
    verifies: &[DecodedVerify<'_>],
    step_intents: &[Option<WholeIntent>],
    payers: Payers<'_>,
    chain: &C,
    known: &[&[u8]],
) -> Result<FlowResolved, VerifyError> {
    let Some(first) = verifies.first() else { return Ok(FlowResolved::None) };
    let Some(intent) = first.flow.get(1..) else {
        return match verifies.iter().all(|verify| verify.flow.is_empty()) {
            true => Ok(FlowResolved::None),
            false => Err(VerifyError::FlowsDiffer),
        };
    };

    let bad = || VerifyError::BadVerifyIntent(first.position);
    let outer = Intent::parse(intent).map_err(|_| bad())?;
    let [interface_address, implementation_address] = crate::registry::intent_versions(&outer)?;
    let (Some(interface), Some(implementation)) =
        (chain.account(&interface_address), chain.account(&implementation_address))
    else {
        return Ok(FlowResolved::Missing(vec![interface_address, implementation_address]));
    };

    let onchain = FlowStep::of_data(
        document(&interface_address, &interface, DocumentKind::Interface, outer.interface())?,
        document(&implementation_address, &implementation, DocumentKind::Implementation, outer.implementation())?,
        first.flow,
    )
    .ok_or_else(bad)?;

    let consecutive = verifies
        .iter()
        .zip(0u8..)
        .all(|(verify, offset)| verify.flow.first().copied() == onchain.at(offset).ok().map(|step| step.position()));

    if !consecutive {
        return Err(VerifyError::FlowsDiffer);
    }

    let Some(step_intents) = step_intents.iter().map(Option::as_ref).collect::<Option<Vec<_>>>() else {
        return Ok(FlowResolved::None);
    };

    let blanks_to_onchain = |whole: &[u8]| {
        verifies.iter().zip(&step_intents).zip(0u8..).all(|((verify, step_intent), offset)| {
            let step = FlowStep { intent: whole, ..onchain }.at(offset);

            step.and_then(|step| step.data(step_intent.private_inputs)).ok().as_deref() == Some(verify.flow)
        })
    };

    let whole = known
        .iter()
        .copied()
        .find(|whole| blanks_to_onchain(whole))
        .ok_or(VerifyError::FlowIntentUnknown(first.position))?;

    let flow = FlowStep { intent: whole, ..onchain };

    step_intents.iter().zip(0u8..).try_for_each(|(step_intent, offset)| {
        let intent = Intent::parse(&step_intent.bytes).map_err(|_| bad())?;

        flow.at(offset)?.check_binding(&intent, payers).map_err(VerifyError::from)
    })?;

    let step_private: Vec<u64> = step_intents.iter().map(|step_intent| step_intent.private_inputs).collect();

    Ok(match flow.render(payers, chain, &step_private)? {
        FlowRender::Missing(addresses) => FlowResolved::Missing(addresses),
        FlowRender::Rendered(part) => FlowResolved::Part(part),
    })
}
