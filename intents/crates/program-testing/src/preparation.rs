use anchor_v2_testing::litesvm::LiteSVM;

use sdp_intents_planner::{
    AccountMap, FlowStep, Instruction, IntentDocuments, Plan, PlanError, PlanRequest, Planner, RemoteAnswer,
    SimulationResult, Step, Witness,
};

use crate::{fetch, simulate, Documents, SCRATCH};
/// [`prepare`] for an intent whose interface has intent outputs, with the witness of each.
pub fn prepare_witnessed(svm: &LiteSVM, documents: &Documents, witnesses: &[Witness<'_>]) -> Result<Plan, PlanError> {
    let request =
        PlanRequest { intents: vec![IntentDocuments { witnesses, ..documents.as_intent() }], ..documents.request() };

    prepare_request(svm, &request, Vec::new())
}

/// [`prepare`] for an intent that states a flow, with the flow's step intents in order.
pub fn prepare_stated(svm: &LiteSVM, documents: &Documents, stated_steps: &[Vec<u8>]) -> Result<Plan, PlanError> {
    let request =
        PlanRequest { intents: vec![IntentDocuments { stated_steps, ..documents.as_intent() }], ..documents.request() };

    prepare_request(svm, &request, Vec::new())
}

/// The instructions that the implementation built for the plan's first intent, without `verify_intent` and
/// the Lighthouse instructions around them.
pub fn built(plan: &Plan) -> &[Instruction] {
    plan.intents.first().and_then(|intent| plan.transaction.instructions.get(intent.span.clone())).unwrap_or_default()
}

/// Runs the planner for one intent, answering each fetch and each simulation from `svm`.
pub fn prepare(svm: &LiteSVM, documents: &Documents) -> Result<Plan, PlanError> {
    prepare_intents(svm, &[documents])
}

/// [`prepare`] for a plan of one or more intents, in order. The first intent's fee payer pays the
/// fee and the rent, with no priority fee.
pub fn prepare_intents(svm: &LiteSVM, intents: &[&Documents]) -> Result<Plan, PlanError> {
    prepare_answering(svm, intents, Vec::new())
}

/// [`prepare_intents`] for remote recipes: each call to an endpoint takes the next of `answers`.
pub fn prepare_answering(svm: &LiteSVM, intents: &[&Documents], answers: Vec<RemoteAnswer>) -> Result<Plan, PlanError> {
    let first = intents.first().ok_or(PlanError::NoIntents)?;
    let request =
        PlanRequest { intents: intents.iter().map(|documents| documents.as_intent()).collect(), ..first.request() };

    prepare_request(svm, &request, answers)
}

/// [`prepare`] for a step of `flow`.
pub fn prepare_flow_step(svm: &LiteSVM, step: &Documents, flow: FlowStep<'_>) -> Result<Plan, PlanError> {
    prepare_flow_steps(svm, &[step], flow)
}

/// [`prepare`] for consecutive steps of `flow` in one transaction, from `flow.step`.
pub fn prepare_flow_steps(svm: &LiteSVM, steps: &[&Documents], flow: FlowStep<'_>) -> Result<Plan, PlanError> {
    let first = steps.first().ok_or(PlanError::NoIntents)?;
    let intents = steps.iter().map(|documents| documents.as_intent()).collect();

    prepare_request(svm, &PlanRequest { intents, flow: Some(flow), ..first.request() }, Vec::new())
}

/// Runs the planner for `request`. Each call to an endpoint takes the next of `answers`.
pub fn prepare_request(
    svm: &LiteSVM,
    request: &PlanRequest<'_>,
    answers: Vec<RemoteAnswer>,
) -> Result<Plan, PlanError> {
    prepare_request_recorded(svm, request, answers).map(|prepared| prepared.plan)
}

/// One simulation that the planner asked for, and the number of accounts in its transaction.
pub struct PreparedSimulation {
    pub result: SimulationResult,
    pub transaction_accounts: usize,
}

/// A plan, with the number of fetch rounds and each simulation in order.
pub struct Prepared {
    pub plan: Plan,
    pub fetches: usize,
    pub simulations: Vec<PreparedSimulation>,
}

/// [`prepare`] that also returns each fetch round and each simulation.
pub fn prepare_recorded(svm: &LiteSVM, documents: &Documents) -> Result<Prepared, PlanError> {
    prepare_request_recorded(svm, &documents.request(), Vec::new())
}

/// [`prepare_request`] that also returns each fetch round and each simulation.
fn prepare_request_recorded(
    svm: &LiteSVM,
    request: &PlanRequest<'_>,
    answers: Vec<RemoteAnswer>,
) -> Result<Prepared, PlanError> {
    let mut answers = answers.into_iter();
    let mut planner = Planner::new(request, SCRATCH)?;
    let mut accounts = AccountMap::default();

    let mut fetches = 0usize;
    let mut simulations = Vec::new();

    loop {
        match planner.next(&accounts)? {
            Step::Fetch(addresses) => {
                fetches = fetches.saturating_add(1);
                let fetched = addresses.iter().map(|address| fetch(svm, address)).collect();
                accounts.insert_fetched(&addresses, fetched);
            }
            Step::Simulate(simulation) => {
                let result = simulate(svm, &simulation);
                let transaction_accounts = simulation.transaction.accounts().len();
                simulations.push(PreparedSimulation { result: result.clone(), transaction_accounts });
                planner.simulated(result)?;
            }
            Step::Call(_) | Step::Shield(_) => planner.called(answers.next().ok_or(PlanError::OutOfOrder)?)?,
            Step::Done(plan) => return Ok(Prepared { plan: *plan, fetches, simulations }),
        }
    }
}
