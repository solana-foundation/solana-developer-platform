use super::execution::{plan, Answered};
use super::inputs::{flow_step, Evidence, PlannerInputs};
use super::references::references;
use crate::intents::progress::TextStep;
use crate::proposals::FoundWitness;
use crate::registry::{catalog, IntentReference, Registry};
use crate::requests::plan::PlanRequest as ApiPlanRequest;
use crate::wallets::Signer;
use crate::{Service, ServiceError};
use sdp_intents_client::{instructions_only, json as plan_json, prepared};
use sdp_intents_compiler::PlanOutput;
use sdp_intents_planner::{Payers, Plan, RemoteAnswer, ShieldedCall};
use serde_json::{json, Value};

/// A plan request as `DESIGN.md`, section 4.1, writes it. The documents come from the registry.
/// With `tamper`, the transaction differs from the plan, as `tamper` says. A request for the
/// instructions alone reads no blockhash.
pub async fn prepare(service: &Service, request: &ApiPlanRequest, tamper: bool) -> Result<Value, ServiceError> {
    match (StepContext { service, tamper, signer: None })
        .prepare(StepInput { request, flow: None, built: None })
        .await?
    {
        Prepared::Step(step) => Ok(step.json),
        Prepared::Build(_) => Err(needs_build()),
        Prepared::Text(_) => {
            Err(ServiceError::invalid_request("a bunker's request runs the loop of `POST /v1/intents`"))
        }
    }
}

/// A step's plan, or the shielded spend that the caller must build before the step can plan.
pub(crate) enum Prepared {
    Step(PreparedStep),
    Build(Box<ShieldedCall>),
    /// The text that the owner of the request's bunker signs, before the step has a transaction.
    Text(TextStep),
}

/// A plan as JSON, and what planning it fixed.
pub(crate) struct PreparedStep {
    pub json: Value,
    pub facts: StepFacts,
}

/// What a step's plan fixes, which a flow keeps in `progress` (`DESIGN.md`, 4.19).
#[derive(Default)]
pub(crate) struct StepFacts {
    /// The last block height at which the step's transaction can land. A plan of instructions alone
    /// has none.
    pub last_valid_block_height: Option<u64>,
}

/// Plans one step. A shielded step plans only with `built`, the spend that the caller's wallet
/// built, because the service holds no key and asks no key holder.
pub(crate) struct StepContext<'s> {
    pub service: &'s Service,
    pub tamper: bool,
    pub signer: Option<&'s Signer>,
}

pub(crate) struct StepInput<'r> {
    pub request: &'r ApiPlanRequest,
    pub flow: Option<FlowRequest<'r>>,
    pub built: Option<RemoteAnswer>,
}

impl StepContext<'_> {
    pub(crate) async fn prepare(&self, input: StepInput<'_>) -> Result<Prepared, ServiceError> {
        let StepInput { request, flow, built } = input;
        let service = self.service;
        let Planned { mut plan, output, found_witnesses } = match planned(service, request, flow, built).await? {
            Planning::Planned(planned) => *planned,
            Planning::Build(call) => return Ok(Prepared::Build(call)),
        };

        if self.tamper {
            tamper_with(&mut plan);
        }

        if let Some(signer) = self.signer {
            if output == PlanOutput::Instructions {
                return Err(ServiceError::invalid_request(
                    "a bunker's step builds its own transaction, so `output` is `transaction`",
                ));
            }

            return crate::bunker::text_step(service, &plan, signer, request).await.map(Prepared::Text);
        }

        let (prepared, expiry) = match output {
            PlanOutput::Instructions => (instructions_only(plan)?, None),
            PlanOutput::Transaction => {
                let recent = service.chain.latest_blockhash().await?;

                (
                    prepared(plan, recent.blockhash, recent.last_valid_block_height)?,
                    Some(recent.last_valid_block_height),
                )
            }
        };

        let facts = StepFacts { last_valid_block_height: expiry };
        let mut json = plan_json::plan(&prepared, request.value()?);
        with_found_witnesses(&mut json, found_witnesses);

        Ok(Prepared::Step(PreparedStep { json, facts }))
    }
}

/// Shows each witness that the service found as `foundWitnesses` of its intent in the plan.
fn with_found_witnesses(plan: &mut Value, found_witnesses: Vec<Option<FoundWitness>>) {
    let intents = plan.get_mut("intents").and_then(Value::as_array_mut).into_iter().flatten();

    intents.zip(found_witnesses).for_each(|(intent, found)| {
        if let (Some(intent), Some(found)) = (intent.as_object_mut(), found) {
            intent.insert("foundWitnesses".to_owned(), json!([found.witness]));
        }
    });
}

pub(super) struct Planned {
    pub plan: Plan,
    pub output: PlanOutput,
    /// The witnesses that the service found for each intent, which the request did not hold.
    found_witnesses: Vec<Option<FoundWitness>>,
}

/// A plan, or the shielded spend that the planner waits for.
pub(super) enum Planning {
    Planned(Box<Planned>),
    Build(Box<ShieldedCall>),
}

pub(super) fn needs_build() -> ServiceError {
    ServiceError::refused(
        "needsBuild",
        "the request holds a shielded step, which the spender's wallet builds. Run it with POST /v1/intents.",
    )
}

/// Checks the request itself: its inputs compile, and each implementation's `applies` checks that
/// need no account hold. A flow plans only its steps, so without this check a flow would drop an
/// input that no step names, such as a memo.
pub async fn check_request(service: &Service, request: &ApiPlanRequest) -> Result<(), ServiceError> {
    let request = request.value()?;
    let references = references(&request)?;
    let documents = Registry { chain: &service.chain }.intent_documents(&references).await?;
    let catalog = catalog(documents.iter().flat_map(|intent| [&intent.interface, &intent.implementation]))?;
    let mut request = request.clone();
    let witnesses = crate::nested::take_witnesses(&mut request);
    witnesses.iter().try_for_each(|witnesses| crate::nested::compile_witnesses(&catalog, witnesses, &[]).map(drop))?;
    let text = crate::amounts::in_base_units(&service.chain, &catalog, &request, None).await?.to_string();
    let compiled = catalog.compile_plan(&text).map_err(|report| ServiceError::compile(&report, &text))?;
    let payers = Payers { fee: &compiled.payers.fee, rent: &compiled.payers.rent };

    compiled.intents.iter().try_for_each(|intent| {
        sdp_intents_engine::Recipe::parse(&intent.interface.bytes, &intent.implementation.bytes, &intent.bytes, payers)
            .map(|_| ())
            .map_err(|error| {
                ServiceError::refused("doesNotApply", format!("the implementation refuses the intent: {error}"))
            })
    })
}

/// The flow that a step's plan request is a step of: the flow's own request, at its pinned
/// versions, and the step's position.
#[derive(Clone, Copy)]
pub(crate) struct FlowRequest<'r> {
    pub(crate) request: &'r ApiPlanRequest,
    pub(crate) step: u8,
    /// The plan is the recovery that the step names.
    pub(crate) recovery: bool,
}

/// Plans `text` with the registry's documents. A remote call or a shielded spend takes `answer`
/// when it is set. A flow's step names its flow, so that its `verify_intent` carries it.
pub(super) async fn planned(
    service: &Service,
    request: &ApiPlanRequest,
    flow: Option<FlowRequest<'_>>,
    answer: Option<RemoteAnswer>,
) -> Result<Planning, ServiceError> {
    let mut request = request.value()?;
    let found_witnesses = crate::proposals::add_found_witnesses(service, &mut request).await?;
    let registry = Registry { chain: &service.chain };
    let nested_steps = crate::nested::NestedSteps::read(&service.chain, &request).await?;
    let all_references: Vec<IntentReference> =
        references(&request)?.into_iter().chain(nested_steps.references()?).collect();
    let documents = registry.intent_documents(&all_references).await?;
    let witnesses = crate::nested::take_witnesses(&mut request);
    let flow_documents = match flow {
        Some(flow) => registry.intent_documents(&references(&flow.request.value()?)?).await?,
        None => Vec::new(),
    };

    let catalog = catalog(
        documents.iter().chain(&flow_documents).flat_map(|intent| [&intent.interface, &intent.implementation]),
    )?;
    let text = crate::amounts::in_base_units(&service.chain, &catalog, &request, None).await?.to_string();
    let compiled = catalog.compile_plan(&text).map_err(|report| ServiceError::compile(&report, &text))?;
    let flow_text = match flow {
        Some(flow) => Some(
            crate::amounts::in_base_units(&service.chain, &catalog, &flow.request.value()?, None).await?.to_string(),
        ),
        None => None,
    };
    let flow_compiled = flow_text
        .as_deref()
        .map(|text| catalog.compile_plan(text).map_err(|report| ServiceError::compile(&report, text)))
        .transpose()?;
    let flow = flow_step(flow, flow_compiled.as_ref(), &flow_documents)?;
    let evidence = Evidence::compile(&catalog, &witnesses, &nested_steps)?;
    let witnesses = evidence.witnesses();
    let inputs = PlannerInputs { compiled: &compiled, witnesses: &witnesses, stated: &evidence.stated, flow };
    let plan_request = inputs.request();

    Ok(match plan(service, &plan_request, answer).await? {
        Answered::Plan(plan) => {
            service.found_witnesses.keep(&found_witnesses);

            Planning::Planned(Box::new(Planned { plan: *plan, output: compiled.output, found_witnesses }))
        }
        Answered::Build(call) => Planning::Build(call),
    })
}

fn tamper_with(plan: &mut Plan) {
    let first_built = plan.intents.first().map(|intent| intent.span.start);
    let byte = first_built
        .and_then(|position| plan.transaction.instructions.get_mut(position))
        .and_then(|instruction| instruction.data.last_mut());

    if let Some(byte) = byte {
        *byte = byte.wrapping_add(1);
    }
}
