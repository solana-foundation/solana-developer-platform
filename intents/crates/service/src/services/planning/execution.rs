use super::verification::lookup_tables;
use crate::{Service, ServiceError};
use sdp_intents_chain::Freshness;
use sdp_intents_client::{fresh_address, remote};
use sdp_intents_planner::{AccountMap, Plan, PlanRequest, Planner, RemoteAnswer, RemoteCall, ShieldedCall, Step};

/// A plan, or the shielded spend that the planner waits for.
pub(super) enum Answered {
    Plan(Box<Plan>),
    Build(Box<ShieldedCall>),
}

pub(super) async fn plan(
    service: &Service,
    request: &PlanRequest<'_>,
    answer: Option<RemoteAnswer>,
) -> Result<Answered, ServiceError> {
    let chain = &service.chain;
    let mut planner = Planner::new(request, fresh_address())?;
    let mut accounts = AccountMap::default();

    loop {
        match planner.next(&accounts)? {
            Step::Fetch(addresses) => {
                let fetched = chain.accounts(&addresses, Freshness::Live).await?;
                accounts.insert_fetched(&addresses, fetched);
            }
            Step::Simulate(simulation) => planner.simulated(chain.simulate(&simulation, &accounts).await?)?,
            Step::Call(call) => match &answer {
                Some(answer) => planner.called(answer.clone())?,
                None => planner.called(call_remote(service, &call).await?)?,
            },
            Step::Shield(call) => match &answer {
                Some(answer) => planner.called(answer.clone())?,
                None => return Ok(Answered::Build(Box::new(call))),
            },
            Step::Done(plan) => return Ok(Answered::Plan(plan)),
        }
    }
}

/// Calls a remote recipe's endpoint through the service's one transport. The planner checks the
/// answer as it checks any recipe.
async fn call_remote(service: &Service, call: &RemoteCall) -> Result<RemoteAnswer, ServiceError> {
    let reply = service.remote.post_json(&call.url, &remote::request_body(call)).await?;
    let answer = remote::answered(reply.status, &reply.answer)?;
    let tables = lookup_tables(&service.chain, &answer.lookup_tables()).await?;

    Ok(answer.read(&tables)?)
}
