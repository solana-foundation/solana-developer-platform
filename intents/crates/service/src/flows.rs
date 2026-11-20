//! `prepare` and `verify`: the planner and the verifier, answered from the cache.

use base64::Engine as _;
use serde_json::{json, Value};

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::message::{read_transaction, LookupTable, WireMessage};
use sdp_intents_client::{fresh_address, instructions_only, json as plan_json, prepared, remote};
use sdp_intents_compiler::{IdRange, PlanOutput};
use sdp_intents_planner::{
    verify_transaction_labeled, AccountMap, FlowStep, IntentDocuments, Payers, Plan, PlanRequest, Planner,
    ProviderSignature, RemoteAnswer, RemoteCall, ShieldedCall, Step, VerifiedProvider, VerifiedTransaction, VerifyStep,
    Witness,
};
use sdp_intents_spec::Address;

use crate::error::ServiceError;
use crate::intents::progress::TextStep;
use crate::proposals::FoundWitness;
use crate::registry::{catalog, IntentReference, Registry};
use crate::wallets::Signer;
use crate::Service;

/// Each `verify_intent` needs its two version accounts, then the accounts that its recipe and its
/// message read. A plan of many intents asks for each kind in one call.
const MAX_VERIFY_ROUNDS: usize = 8;

/// A plan request as `DESIGN.md`, section 4.1, writes it. The documents come from the registry.
/// With `tamper`, the transaction differs from the plan, as `tamper` says. A request for the
/// instructions alone reads no blockhash.
pub async fn prepare(service: &Service, text: &str, tamper: bool) -> Result<Value, ServiceError> {
    match prepare_step(service, text, None, tamper, None, None).await? {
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
pub(crate) async fn prepare_step(
    service: &Service,
    text: &str,
    flow: Option<FlowRequest<'_>>,
    tamper: bool,
    built: Option<RemoteAnswer>,
    signer: Option<&Signer>,
) -> Result<Prepared, ServiceError> {
    let request: Value = serde_json::from_str(text)?;
    let Planned { mut plan, output, found_witnesses } = match planned(service, text, flow, built).await? {
        Planning::Planned(planned) => *planned,
        Planning::Build(call) => return Ok(Prepared::Build(call)),
    };

    if tamper {
        tamper_with(&mut plan);
    }

    if let Some(signer) = signer {
        if output == PlanOutput::Instructions {
            return Err(ServiceError::invalid_request(
                "a bunker's step builds its own transaction, so `output` is `transaction`",
            ));
        }

        return crate::bunker::text_step(service, &plan, signer, &request).await.map(Prepared::Text);
    }

    let (prepared, expiry) = match output {
        PlanOutput::Instructions => (instructions_only(plan)?, None),
        PlanOutput::Transaction => {
            let recent = service.chain.latest_blockhash().await?;

            (prepared(plan, recent.blockhash, recent.last_valid_block_height)?, Some(recent.last_valid_block_height))
        }
    };

    let facts = StepFacts { last_valid_block_height: expiry };
    let mut json = plan_json::plan(&prepared, request);
    with_found_witnesses(&mut json, found_witnesses);

    Ok(Prepared::Step(PreparedStep { json, facts }))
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

struct Planned {
    plan: Plan,
    output: PlanOutput,
    /// The witnesses that the service found for each intent, which the request did not hold.
    found_witnesses: Vec<Option<FoundWitness>>,
}

/// A plan, or the shielded spend that the planner waits for.
enum Planning {
    Planned(Box<Planned>),
    Build(Box<ShieldedCall>),
}

fn needs_build() -> ServiceError {
    ServiceError::refused(
        "needsBuild",
        "the request holds a shielded step, which the spender's wallet builds. Run it with POST /v1/intents.",
    )
}

/// Checks the request itself: its inputs compile, and each implementation's `applies` checks that
/// need no account hold. A flow plans only its steps, so without this check a flow would drop an
/// input that no step names, such as a memo.
pub async fn check_request(service: &Service, request: &Value) -> Result<(), ServiceError> {
    let references = references(request)?;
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
    pub(crate) request: &'r Value,
    pub(crate) step: u8,
    /// The plan is the recovery that the step names.
    pub(crate) recovery: bool,
}

/// Plans `text` with the registry's documents. A remote call or a shielded spend takes `answer`
/// when it is set. A flow's step names its flow, so that its `verify_intent` carries it.
async fn planned(
    service: &Service,
    text: &str,
    flow: Option<FlowRequest<'_>>,
    answer: Option<RemoteAnswer>,
) -> Result<Planning, ServiceError> {
    let mut request: Value = serde_json::from_str(text)?;
    let found_witnesses = crate::proposals::add_found_witnesses(service, &mut request).await?;
    let registry = Registry { chain: &service.chain };
    let nested_steps = crate::nested::NestedSteps::read(&service.chain, &request).await?;
    let all_references: Vec<IntentReference> =
        references(&request)?.into_iter().chain(nested_steps.references()?).collect();
    let documents = registry.intent_documents(&all_references).await?;
    let witnesses = crate::nested::take_witnesses(&mut request);
    let flow_documents = match flow {
        Some(flow) => registry.intent_documents(&references(flow.request)?).await?,
        None => Vec::new(),
    };

    let catalog = catalog(
        documents.iter().chain(&flow_documents).flat_map(|intent| [&intent.interface, &intent.implementation]),
    )?;
    let text = crate::amounts::in_base_units(&service.chain, &catalog, &request, None).await?.to_string();
    let compiled = catalog.compile_plan(&text).map_err(|report| ServiceError::compile(&report, &text))?;
    let flow_text = match flow {
        Some(flow) => {
            Some(crate::amounts::in_base_units(&service.chain, &catalog, flow.request, None).await?.to_string())
        }
        None => None,
    };
    let flow_compiled = flow_text
        .as_deref()
        .map(|text| catalog.compile_plan(text).map_err(|report| ServiceError::compile(&report, text)))
        .transpose()?;
    let flow_step = match (flow, &flow_compiled, flow_documents.as_slice()) {
        (Some(flow), Some(compiled), [documents]) => match compiled.intents.as_slice() {
            [intent] => Some(FlowStep {
                interface: &documents.interface.bytes,
                implementation: &documents.implementation.bytes,
                intent: &intent.bytes,
                step: flow.step,
                recovery: flow.recovery,
            }),
            _ => return Err(ServiceError::refused("flow", "a flow request holds one intent")),
        },
        (None, ..) => None,
        _ => return Err(ServiceError::refused("flow", "a flow request holds one intent")),
    };
    let compiled_witnesses = witnesses
        .iter()
        .zip(nested_steps.witnesses.iter().map(Vec::as_slice).chain(core::iter::repeat(&[][..])))
        .map(|(witnesses, steps)| crate::nested::compile_witnesses(&catalog, witnesses, steps))
        .collect::<Result<Vec<_>, _>>()?;
    let stated_steps = nested_steps
        .stated
        .iter()
        .map(|steps| crate::nested::compile_steps(&catalog, steps))
        .collect::<Result<Vec<_>, _>>()?;
    let planner_witnesses: Vec<Vec<Witness<'_>>> = compiled_witnesses
        .iter()
        .map(|witnesses| {
            witnesses
                .iter()
                .map(|witness| Witness {
                    interface: &witness.interface,
                    implementation: &witness.implementation,
                    intent: &witness.intent,
                    rent_payer: witness.rent_payer,
                    steps: &witness.steps,
                })
                .collect()
        })
        .collect();
    let plan_request = PlanRequest {
        intents: compiled
            .intents
            .iter()
            .zip(planner_witnesses.iter().map(Vec::as_slice).chain(core::iter::repeat(&[][..])))
            .zip(stated_steps.iter().map(Vec::as_slice).chain(core::iter::repeat(&[][..])))
            .map(|((intent, witnesses), stated_steps)| IntentDocuments {
                interface: &intent.interface.bytes,
                implementation: &intent.implementation.bytes,
                intent: &intent.bytes,
                witnesses,
                stated_steps,
            })
            .collect(),
        payers: Payers { fee: &compiled.payers.fee, rent: &compiled.payers.rent },
        priority_fee_lamports: compiled.priority_fee_lamports,
        valid_for_seconds: compiled.valid_for_seconds,
        flow: flow_step,
        labels: compiled.labels,
    };

    Ok(match plan(service, &plan_request, answer).await? {
        Answered::Plan(plan) => {
            service.found_witnesses.keep(&found_witnesses);

            Planning::Planned(Box::new(Planned { plan: *plan, output: compiled.output, found_witnesses }))
        }
        Answered::Build(call) => Planning::Build(call),
    })
}

/// A body of `{ "message": base64, "expected": text }`, or of `{ "transaction": base64 }` with a
/// whole transaction in wire form, whose signatures it ignores. Either is of any version.
/// `expected` is the plan's message, when the caller has one. A provider's transaction also holds
/// `presigned` and the plan's `request`, and is planned again with the transaction as the
/// endpoint's answer.
pub async fn verify(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let chain = &service.chain;
    let message = message_of(body)?;
    let tables = lookup_tables(chain, &message.lookup_tables()).await?;
    let expected = body.get("expected").and_then(Value::as_str);
    let presigned = presigned(body)?;

    let known = plan_json::known_intents(body.get("intents")).map_err(ServiceError::invalid_request)?;
    let labels = body.get("labels").or_else(|| body.pointer("/request/labels"));
    let book = plan_json::book(labels).map_err(ServiceError::invalid_request)?;

    if presigned.is_empty() {
        let transaction = message.decode(&tables)?;

        return Ok(plan_json::verified(&verified(chain, &transaction, &known, book.as_ref()).await?, expected));
    }

    let request = body
        .get("request")
        .ok_or_else(|| ServiceError::invalid_request("a provider's transaction needs its `request`"))?;
    let frozen = remote::frozen_from_parts(&message, presigned, &tables)?;
    let answer = RemoteAnswer::transaction(frozen, Vec::new());
    let replanned = match planned(service, &request.to_string(), None, Some(answer)).await? {
        Planning::Planned(planned) => VerifiedProvider::of(planned.plan, message.bytes())?,
        Planning::Build(_) => return Err(needs_build()),
    };

    Ok(json!({
        "message": replanned.message(),
        "matches": expected.map(|expected| expected == replanned.message()),
        "intents": [],
        "unverified": [],
        "checkedBy": "simulation",
    }))
}

/// The message of `message`, or of the wire transaction in `transaction`.
pub fn message_of(body: &Value) -> Result<WireMessage, ServiceError> {
    let base64_of = |key: &str| {
        body.get(key).and_then(Value::as_str).map(|text| {
            base64::engine::general_purpose::STANDARD
                .decode(text)
                .map_err(|error| ServiceError::invalid_request(format!("`{key}` is not base64: {error}")))
        })
    };

    match (base64_of("message"), base64_of("transaction")) {
        (Some(message), None) => Ok(WireMessage::parse(&message?)?),
        (None, Some(transaction)) => Ok(read_transaction(&transaction?)?.message),
        _ => Err(ServiceError::invalid_request(
            "the body holds `message`, the base64 of a message, or `transaction`, the base64 of a transaction",
        )),
    }
}

/// The lookup tables at `addresses`, read live, because a table can grow.
pub(crate) async fn lookup_tables(chain: &CachedRpc, addresses: &[Address]) -> Result<Vec<LookupTable>, ServiceError> {
    if addresses.is_empty() {
        return Ok(Vec::new());
    }

    let fetched = chain.accounts(addresses, Freshness::Live).await?;

    Ok(addresses
        .iter()
        .zip(&fetched)
        .map(|(address, account)| LookupTable::read(*address, account.as_ref()))
        .collect::<Result<Vec<_>, _>>()?)
}

/// Changes the last data byte of the first built instruction, and keeps the message. The client's
/// verifier reads only `verify_intent`, so it still renders the plan's message, and `verify_intent`
/// refuses the transaction onchain. The playground shows that refusal.
fn tamper_with(plan: &mut Plan) {
    let first_built = plan.intents.first().map(|intent| intent.span.start);
    let byte = first_built
        .and_then(|position| plan.transaction.instructions.get_mut(position))
        .and_then(|instruction| instruction.data.last_mut());

    if let Some(byte) = byte {
        *byte = byte.wrapping_add(1);
    }
}

/// A plan, or the shielded spend that the planner waits for.
enum Answered {
    Plan(Box<Plan>),
    Build(Box<ShieldedCall>),
}

async fn plan(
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

/// `known` are the caller's whole intents, which a private intent's message and a flow's part
/// render from.
async fn verified(
    chain: &CachedRpc,
    transaction: &sdp_intents_planner::Transaction,
    known: &[Vec<u8>],
    book: Option<&Address>,
) -> Result<VerifiedTransaction, ServiceError> {
    let mut accounts = AccountMap::default();
    let known: Vec<&[u8]> = known.iter().map(Vec::as_slice).collect();

    for _ in 0..MAX_VERIFY_ROUNDS {
        match verify_transaction_labeled(transaction, &accounts, &known, book)? {
            VerifyStep::Fetch(addresses) => {
                let fetched = chain.accounts(&addresses, Freshness::Live).await?;
                accounts.insert_fetched(&addresses, fetched);
            }
            VerifyStep::Done(verified) => return Ok(*verified),
        }
    }

    Err(ServiceError::refused(
        "verify",
        format!("the verifier asked for accounts in more than {MAX_VERIFY_ROUNDS} rounds"),
    ))
}

/// The interface and the implementation of each intent, read before the compile, so that the
/// service knows which documents to load.
fn references(request: &Value) -> Result<Vec<IntentReference>, ServiceError> {
    let intents = request
        .get("intents")
        .and_then(Value::as_array)
        .ok_or_else(|| ServiceError::invalid_request("`intents` is a list of intents"))?;

    let nested = intents
        .iter()
        .enumerate()
        .map(|(position, intent)| crate::nested::references(intent, position))
        .collect::<Result<Vec<_>, _>>()?;

    let own = intents
        .iter()
        .enumerate()
        .map(|(position, intent)| {
            let range = |key: &str| {
                let text = intent.get(key).and_then(Value::as_str).ok_or_else(|| {
                    ServiceError::invalid_request(format!(
                        "intent {position} has no `{key}`, such as `solana.org/token.transfer@^1`"
                    ))
                })?;

                IdRange::parse(text)
                    .map_err(|reason| ServiceError::invalid_request(format!("intent {position}: {reason}")))
            };
            // An intent's implementation is always approved, because `verify_intent` checks it.
            Ok(IntentReference {
                interface: range("interface")?,
                implementation: range("implementation")?,
                allow_unapproved: false,
            })
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;

    Ok(own.into_iter().chain(nested.into_iter().flatten()).collect())
}

/// The RPC requests that one plan made. The cache's hits and misses count accounts, so only
/// `/metrics` shows them.
pub fn calls_json(calls: sdp_intents_chain::RpcCalls) -> Value {
    json!({
        "getMultipleAccounts": calls.get_multiple_accounts,
        "simulateTransaction": calls.simulate_transaction,
        "getLatestBlockhash": calls.get_latest_blockhash,
        "getBlockHeight": calls.get_block_height,
        "getSignatureStatuses": calls.get_signature_statuses,
        "getSignaturesForAddress": calls.get_signatures_for_address,
        "getTransaction": calls.get_transaction,
    })
}

/// The provider's signatures that a plan of a provider's transaction holds, as `presigned`.
fn presigned(body: &Value) -> Result<Vec<ProviderSignature>, ServiceError> {
    sdp_intents_planner::json::presigned_from_json(body.get("presigned")).map_err(ServiceError::invalid_request)
}
