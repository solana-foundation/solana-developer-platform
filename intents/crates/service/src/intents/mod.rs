//! `POST /v1/intents` and `POST /v1/intents/continue`: the loop of `DESIGN.md`, 4.1 and 4.19.
//! Each call finds the flow's position from the chain, then answers what the caller does next: sign
//! a step, wait for a condition, or nothing, because the flow is done. The service keeps no state:
//! everything that the chain cannot show is in `progress`, which the caller sends back.

mod conditions;
mod events;
mod flow;
mod guarantees;
mod landed;
pub(crate) mod progress;
mod stop;

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};

use sdp_intents_chain::Confirmed;
use sdp_intents_client::remote;
use sdp_intents_compiler::IdRange;
use sdp_intents_planner::{RemoteAnswer, ShieldedCall};

use crate::error::{ServiceError, DOES_NOT_FIT};
use crate::flows::{prepare_step, Prepared};
use crate::registry::{pick, IndexKey, Registry};
use crate::wallets::Execution;
use crate::Service;
use conditions::Bound;
use flow::{Bindings, Flow, FlowStep, StepIntent, Steps, Which};
use progress::{Expiry, PlannedStep, Progress, TextStep, UnsignedText, VERSION};

/// How long a caller waits before it asks again, when nothing tells it sooner.
const CHECK_AFTER: Duration = Duration::from_secs(2);

/// With `tamper`, the first step's transaction differs from its plan, as `flows::prepare` says.
pub async fn start(service: &Service, text: &str, tamper: bool) -> Result<Value, ServiceError> {
    let mut request: Value = serde_json::from_str(text)?;
    let wallet = crate::wallets::take_wallet(&mut request)?;
    let execution = crate::wallets::take_execution(&mut request)?;
    let signer = crate::wallets::resolve(service, wallet.as_ref(), execution, &mut request).await?;

    crate::flows::check_request(service, &request).await?;

    let unpinned = Progress {
        v: VERSION,
        request,
        pins: Vec::new(),
        steps: BTreeMap::new(),
        stopping: false,
        stopped: None,
        signer,
        wallet,
        execution,
        searched: BTreeMap::new(),
        outcome: None,
    };
    let pinned = pins(service, &unpinned).await?;
    let warnings = deprecation_warnings(service, &pinned).await?;
    let pins = pinned.into_iter().map(|pin| pin.id).collect();

    let mut answered = advance(
        service,
        Progress { pins, ..unpinned },
        Advance { signatures: Vec::new(), built: None, tamper, stop: false },
    )
    .await?;
    if let Some(answered) = answered.as_object_mut() {
        answered.insert("warnings".to_owned(), Value::from(warnings));
    }

    Ok(answered)
}

/// The request's `signer`, which the plan itself does not hold: `{ "bunker": <owner> }` when a
/// bunker's owner signs each step's text (`programs/bunker`).
/// A body of `{ progress, signatures?, built? }`. `signatures` holds one entry for each step of the
/// last `sign`, in order: a transaction's signature, or the signature of a bunker's text. `built` is the spend that the caller's wallet built for the last `build`.
pub async fn resume(service: &Service, body: &Value, tamper: bool) -> Result<Value, ServiceError> {
    let mut progress = Progress::read(body.get("progress"))?;
    progress.signer =
        crate::wallets::resolve(service, progress.wallet.as_ref(), progress.execution, &mut progress.request).await?;
    let signatures = strings(body.get("signatures"), "signatures")?;

    let built = match body.get("built") {
        Some(built) => Some(Built::read(service, built).await?),
        None => None,
    };

    let stop = body.get("stop").and_then(Value::as_bool).unwrap_or(false);

    advance(service, progress, Advance { signatures, built, tamper, stop }).await
}

/// What one call adds to the flow.
struct Advance {
    signatures: Vec<String>,
    built: Option<Built>,
    tamper: bool,
    /// The caller stops the flow, and the service plans the recovery of the last step that landed.
    stop: bool,
}

/// A shielded spend that the caller's wallet built: its pool instructions, which the planner checks
/// as a remote recipe's, and the accounts that the pool creates for its nullifiers. The caller can
/// lie only about its own flow: false nullifier accounts make a `spent` condition wrong for it.
struct Built {
    answer: RemoteAnswer,
    nullifier_accounts: Vec<String>,
}

impl Built {
    async fn read(service: &Service, built: &Value) -> Result<Self, ServiceError> {
        let answer = remote::read_answer(built)?;
        let tables = crate::flows::lookup_tables(&service.chain, &answer.lookup_tables()).await?;
        let nullifier_accounts = strings(built.get("nullifierAccounts"), "nullifierAccounts")?;

        Ok(Self { answer: answer.read(&tables)?, nullifier_accounts })
    }
}

/// A list of strings, or none when the key is absent. Any other value is refused, so a malformed
/// entry is never dropped.
fn strings(listed: Option<&Value>, key: &str) -> Result<Vec<String>, ServiceError> {
    let refused = || ServiceError::invalid_request(format!("`{key}` is a list of strings"));

    match listed {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            items.iter().map(|item| item.as_str().map(str::to_owned).ok_or_else(refused)).collect()
        }
        Some(_) => Err(refused()),
    }
}

async fn advance(service: &Service, mut progress: Progress, call: Advance) -> Result<Value, ServiceError> {
    let steps = steps(service, &progress).await?;
    let names: Vec<String> = steps.names().into_iter().map(str::to_owned).collect();
    let recording: Vec<String> =
        names.iter().cloned().chain(names.iter().map(|name| stop::recovery_name(name))).collect();
    let (text_signature, signatures) = match progress.awaits_text() {
        true => (call.signatures.into_iter().next(), Vec::new()),
        false => (None, call.signatures),
    };
    record_signatures(&mut progress, &recording, signatures);

    let outcomes = Outcomes::read(service, &progress).await?;
    landed::record(service, &mut progress, &outcomes, &recording).await?;
    let current = match position(service, &steps, &progress, &outcomes).await? {
        Some(last) => last.saturating_add(1),
        None => 0,
    };
    let stopped = progress.stopping || call.stop;

    if stopped {
        let at = stop::Stopping { steps: &steps, names: &names, current, outcomes: &outcomes };

        return stop::advance(service, progress, at, call.built, call.tamper).await;
    }

    let list = |progress: &Progress| StepList::new(progress, &names, current);

    let Some(name) = names.get(current) else {
        let next = completion(service, &steps, &mut progress, &outcomes).await?;

        return answer(&progress, &list(&progress), next);
    };

    match authorization(service, &mut progress, name, text_signature).await? {
        Authorization::Next(next) => return answer(&progress, &list(&progress), next),
        Authorization::Submitted => {
            let call = Advance { signatures: Vec::new(), built: None, tamper: call.tamper, stop: false };

            return Box::pin(advance(service, progress, call)).await;
        }
        Authorization::Absent => {}
    }

    match in_flight(service, &progress, name, &outcomes).await? {
        Flight::Pending(step) => return answer(&progress, &list(&progress), sign(step)),
        Flight::Landing(until) => return answer(&progress, &list(&progress), until),
        Flight::Gone => progress.clear_planned(name),
        Flight::Idle => {}
    }

    if let Some(ready) = steps.condition(current, Which::Ready) {
        let bound = Bound::new(ready, &Bindings { progress: &progress })?;
        let holds = match &steps {
            Steps::Flow(flow) if bound.kind == "event" => {
                let key = format!("{name}.ready");

                events::holds(service, flow, &bound, &mut progress, outcomes.latest(), &key).await?
            }
            Steps::Single | Steps::Flow(_) => bound.holds(service).await?,
        };

        if !holds {
            return answer(&progress, &list(&progress), wait(name, &bound));
        }
    }

    let next = match pack_len(service, &steps, &progress, current).await? {
        1 => {
            let only = names.get(current..=current).ok_or_else(|| ServiceError::refused("flow", "no such step"))?;
            let target = plan_target(&steps, &progress, current, only)?;

            plan_intent(service, &mut progress, target, call.built, call.tamper).await?
        }
        len => {
            plan_pack(service, &mut progress, &steps, PackStart { current, names: &names, len }, call.tamper).await?
        }
    };

    answer(&progress, &list(&progress), next)
}

enum Authorization {
    Next(Value),
    Submitted,
    Absent,
}

async fn authorization(
    service: &Service,
    progress: &mut Progress,
    name: &str,
    signature: Option<String>,
) -> Result<Authorization, ServiceError> {
    let Some(unsigned) = progress.unsigned_text(name) else { return Ok(Authorization::Absent) };

    match signature {
        Some(signature) => {
            let step = signed_text(service, progress, unsigned, &signature).await?;

            Ok(match progress.execution {
                Execution::Wallet => Authorization::Next(sign(step)),
                Execution::Relay { .. } => Authorization::Submitted,
            })
        }
        None if now_seconds() <= unsigned.text.expires_at => Ok(Authorization::Next(sign(unsigned.text.step))),
        None => {
            unsigned.steps.iter().for_each(|step| progress.step(step).text = None);

            Ok(Authorization::Absent)
        }
    }
}

async fn completion(
    service: &Service,
    steps: &Steps,
    progress: &mut Progress,
    outcomes: &Outcomes,
) -> Result<Value, ServiceError> {
    match steps {
        Steps::Flow(flow) if !flow.outcomes.is_empty() => {
            let last = steps.names().last().copied().unwrap_or_default();

            events::outcome(service, flow, progress, outcomes.latest(), last).await
        }
        Steps::Single | Steps::Flow(_) => Ok(done(steps, progress)),
    }
}

/// How many steps from `current` share one transaction: each later step joins while its bytes do
/// not depend on the earlier ones (`Steps::joins_earlier`), and every step's recipe is static or a
/// program, which the planner builds on the state that the earlier segments leave. A remote
/// endpoint or a shielded spend reads the chain without them.
async fn pack_len(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    current: usize,
) -> Result<usize, ServiceError> {
    let Steps::Flow(flow) = steps else { return Ok(1) };
    let mut len = 0usize;

    for (position, step) in flow.steps.iter().enumerate().skip(current) {
        let joins = position == current || steps.joins_earlier(position);

        if !joins || !builds_on_earlier(service, progress, step).await? {
            break;
        }

        len = len.saturating_add(1);
    }

    Ok(len.max(1))
}

async fn builds_on_earlier(service: &Service, progress: &Progress, step: &FlowStep) -> Result<bool, ServiceError> {
    let Some(range) = step.intent.implementation.as_deref() else { return Ok(false) };
    let id = range.split_once('@').map_or(range, |(id, _)| id);
    let Some(exact) = progress.pinned(id) else { return Ok(false) };
    let pinned = IdRange::parse(exact).map_err(ServiceError::invalid_request)?;
    let published =
        crate::resources::version(&service.chain, IndexKey::implementation(&pinned.id), pinned.lowest).await?;

    Ok(matches!(published.pointer("/document/recipe/kind").and_then(Value::as_str), Some("static" | "program")))
}

/// The steps that a pack would hold, from `current`.
struct PackStart<'n> {
    current: usize,
    names: &'n [String],
    len: usize,
}

/// The `sign` of the most steps from `current` that fit one transaction, down to one step.
async fn plan_pack(
    service: &Service,
    progress: &mut Progress,
    steps: &Steps,
    start: PackStart<'_>,
    tamper: bool,
) -> Result<Value, ServiceError> {
    for len in (1..=start.len).rev() {
        let names = start
            .names
            .get(start.current..start.current.saturating_add(len))
            .ok_or_else(|| ServiceError::refused("flow", "no such step"))?;
        let target = plan_target(steps, progress, start.current, names)?;

        match plan_intent(service, progress, target, None, tamper).await {
            Err(error) if error.code == DOES_NOT_FIT && len > 1 => continue,
            planned => return planned,
        }
    }

    Err(ServiceError::refused("flow", "no step to plan"))
}

/// The names of the request's steps, the position of the first step that is not done, and the last
/// step that its transaction packs.
struct StepList<'n> {
    names: &'n [String],
    current: usize,
    through: usize,
    /// The caller stopped the flow, so no step at or after `current` runs.
    stopped: bool,
}

impl<'n> StepList<'n> {
    fn new(progress: &Progress, names: &'n [String], current: usize) -> Self {
        let through = current.saturating_add(progress.packed_after(names, current));

        Self { names, current, through, stopped: false }
    }

    fn stopped(names: &'n [String], current: usize) -> Self {
        Self { names, current, through: current, stopped: true }
    }

    /// Each step's name and state, so a caller can show the flow as a wizard.
    fn json(&self) -> Value {
        let state = |position: usize| match position {
            _ if position < self.current => "done",
            _ if self.stopped => "stopped",
            _ if position <= self.through => "current",
            _ => "pending",
        };

        self.names
            .iter()
            .enumerate()
            .map(|(position, name)| json!({ "name": name, "state": state(position) }))
            .collect()
    }

    /// After the last step lands, or a stopped flow's recovery, the request is done, so the caller
    /// need not call `continue`.
    fn then(&self) -> &'static str {
        match self.stopped || self.through.saturating_add(1) >= self.names.len() {
            true => "done",
            false => "continue",
        }
    }
}

/// The signatures of the last `sign` belong to the first step that is planned and unsigned, and to
/// each step that its transaction packs.
fn record_signatures(progress: &mut Progress, names: &[String], signatures: Vec<String>) {
    if signatures.is_empty() {
        return;
    }

    let unsigned = names.iter().find_map(|name| {
        let planned = progress.steps.get(name.as_str())?.planned.as_ref()?;

        planned.signatures.is_empty().then(|| planned.step.clone())
    });
    let Some(step) = unsigned else { return };

    progress
        .steps
        .values_mut()
        .filter_map(|record| record.planned.as_mut())
        .filter(|planned| planned.step == step)
        .for_each(|planned| planned.signatures = signatures.clone());
}

/// The last step that is done, scanning from the end, so that a condition can turn false again,
/// such as a balance that a later step spends.
async fn position(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    outcomes: &Outcomes,
) -> Result<Option<usize>, ServiceError> {
    let names = steps.names();

    for position in (0..names.len()).rev() {
        if step_done(service, steps, progress, position, outcomes).await? {
            return Ok(Some(position));
        }
    }

    Ok(None)
}

/// A step is done when its planned transaction landed, or when its `done` condition holds. Any spend
/// of the notes creates their nullifier accounts, so a `spent` condition alone does not prove that
/// this step landed.
async fn step_done(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    position: usize,
    outcomes: &Outcomes,
) -> Result<bool, ServiceError> {
    let landed = steps.names().get(position).and_then(|name| outcomes.of(name)) == Some(true);

    if landed {
        return Ok(true);
    }

    let bound = match steps.condition(position, Which::Done) {
        Some(done) if !done.contains_key("spent") => Bound::new(done, &Bindings { progress })?,
        _ => return Ok(false),
    };

    match steps {
        Steps::Flow(flow) if bound.kind == "event" => {
            let key = format!("{}.done", steps.names().get(position).copied().unwrap_or_default());

            let found = events::search(service, flow, &bound, progress, outcomes.latest(), &key).await?;

            Ok(matches!(found, events::Search::Found(_)))
        }
        Steps::Single | Steps::Flow(_) => bound.holds(service).await,
    }
}

/// What the cluster says of each planned step's first signature, from one status read. The slots
/// come from that read, so the newest landed step is a fact of the chain and not of `progress`.
struct Outcomes(BTreeMap<String, Confirmed>);

impl Outcomes {
    async fn read(service: &Service, progress: &Progress) -> Result<Self, ServiceError> {
        let sent: Vec<(&String, solana_signature::Signature)> = progress
            .steps
            .iter()
            .filter_map(|(name, record)| Some((name, record.planned.as_ref()?.signatures.first()?)))
            .map(|(name, text)| {
                let signature =
                    text.parse().map_err(|_| ServiceError::invalid_request(format!("`{text}` is not a signature")))?;

                Ok((name, signature))
            })
            .collect::<Result<_, ServiceError>>()?;

        if sent.is_empty() {
            return Ok(Self(BTreeMap::new()));
        }

        let signatures: Vec<_> = sent.iter().map(|(_, signature)| *signature).collect();
        let confirmed = service.chain.confirmed(&signatures).await?;

        Ok(Self(
            sent.iter()
                .zip(confirmed)
                .filter_map(|((name, _), confirmed)| Some(((*name).clone(), confirmed?)))
                .collect(),
        ))
    }

    /// Whether the step's transaction landed, failed, or is unknown to the cluster.
    fn of(&self, name: &str) -> Option<bool> {
        self.0.get(name).map(Confirmed::succeeded)
    }

    /// The newest step whose transaction landed and succeeded, which an event condition searches
    /// after.
    fn latest(&self) -> Option<&Confirmed> {
        self.0.values().filter(|confirmed| confirmed.succeeded()).max_by_key(|confirmed| confirmed.slot())
    }
}

/// The state of a step's planned transaction.
enum Flight {
    /// Nothing is planned.
    Idle,
    /// Planned and unexpired, with no signature known: the caller gets the same step again.
    Pending(Value),
    /// Signed and unexpired: the caller waits until it lands or expires.
    Landing(Value),
    /// Failed, or expired with a signature that the cluster does not hold: the step plans again.
    Gone,
}

async fn in_flight(
    service: &Service,
    progress: &Progress,
    name: &str,
    outcomes: &Outcomes,
) -> Result<Flight, ServiceError> {
    let Some(planned) = progress.steps.get(name).and_then(|record| record.planned.as_ref()) else {
        return Ok(Flight::Idle);
    };
    if outcomes.of(name) == Some(false) {
        return Ok(Flight::Gone);
    }

    // A plan of instructions alone has no blockhash, so only the caller's signature tells whether
    // the transaction that it compiled landed.
    let Some(expires) = planned.expires else {
        return match planned.signatures.is_empty() {
            true => Err(ServiceError::refused(
                "signatureNeeded",
                format!("step `{name}` holds instructions that the caller compiled. Send the signature of that transaction."),
            )),
            false => Ok(Flight::Landing(json!({
                "kind": "wait",
                "step": name,
                "until": { "landed": planned.signatures },
                "message": format!("step `{name}` lands"),
                "checkAfter": check_after(),
            }))),
        };
    };

    let live = service.chain.block_height().await? <= expires.block_height;

    // Only the cluster's record of the signature proves that an expired step did not land. A `done`
    // condition that does not hold proves nothing: an indexer can lag, and a forester closes the
    // nullifier accounts.
    match (live, planned.signatures.is_empty()) {
        (true, true) => Ok(Flight::Pending(planned.step.clone())),
        (true, false) => Ok(Flight::Landing(landing_wait(name, planned, expires))),
        (false, false) => Ok(Flight::Gone),
        (false, true) => Err(ServiceError::refused(
            "signatureNeeded",
            format!(
                "step `{name}` expired, and without its signature the service cannot tell whether it landed. \
                 Send the signature, or start again."
            ),
        )),
    }
}

/// What one plan of a request is: its plan request, and for a flow, the flow's own request and
/// the plan's place in it. `names` are the steps that the plan packs, from `position`.
struct PlanTarget<'n> {
    text: String,
    outer: Option<Value>,
    position: u8,
    recovery: bool,
    names: &'n [String],
}

/// The steps from `position` that `names` name, as one plan request.
fn plan_target<'n>(
    steps: &Steps,
    progress: &Progress,
    position: usize,
    names: &'n [String],
) -> Result<PlanTarget<'n>, ServiceError> {
    let position_byte =
        u8::try_from(position).map_err(|_| ServiceError::refused("flow", "a flow holds at most 127 steps"))?;
    let (text, outer) = match steps {
        Steps::Single => (progress.request.to_string(), None),
        Steps::Flow(flow) => {
            let packed: Vec<&StepIntent> =
                flow.steps.iter().skip(position).take(names.len()).map(|step| &step.intent).collect();
            let bindings = Bindings { progress };

            (bindings.steps_request(&packed)?, Some(bindings.pinned_request()))
        }
    };

    Ok(PlanTarget { text, outer, position: position_byte, recovery: false, names })
}

/// The `sign` of a step or a recovery, or the `build` that the caller's wallet answers before it
/// can plan.
async fn plan_intent(
    service: &Service,
    progress: &mut Progress,
    target: PlanTarget<'_>,
    built: Option<Built>,
    tamper: bool,
) -> Result<Value, ServiceError> {
    let PlanTarget { text, outer, position, recovery, names } = target;
    let name = names.first().map(String::as_str).unwrap_or_default();
    let flow = outer.as_ref().map(|request| crate::flows::FlowRequest { request, step: position, recovery });
    let (built, nullifier_accounts) = match built {
        Some(Built { answer, nullifier_accounts }) => (Some(answer), nullifier_accounts),
        None => (None, Vec::new()),
    };
    let signer = progress.signer.clone();
    let prepared = match prepare_step(service, &text, flow, tamper, built, signer.as_ref()).await? {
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
async fn signed_text(
    service: &Service,
    progress: &mut Progress,
    unsigned: UnsignedText,
    signature: &str,
) -> Result<Value, ServiceError> {
    let fee_payer = progress.request.pointer("/payers/fee").and_then(Value::as_str).unwrap_or_default().to_owned();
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

/// A bunker's text as a step of a `sign`: the wallet signs the text, not a transaction, and the
/// caller sends its signature back in `continue`.
fn text_step(text: Value, names: &[String]) -> Value {
    let name = names.first().cloned().unwrap_or_default();
    let packed = (names.len() > 1).then(|| ("steps".to_owned(), json!(names)));
    let named = [("name".to_owned(), Value::from(name)), ("signs".to_owned(), Value::from("text"))];
    let fields = match text {
        Value::Object(fields) => fields,
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => serde_json::Map::new(),
    };

    Value::Object(named.into_iter().chain(packed).chain(fields).collect())
}

fn now_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

/// Asks the caller to have its wallet build `spend`, and to call `continue` with what it built.
fn build(name: &str, spend: &ShieldedCall) -> Value {
    json!({ "kind": "build", "step": name, "spend": crate::shielded::spend_json(spend) })
}

/// A plan as a step of a `sign`: its own fields, without the plan's envelope, which `progress`
/// already holds. The fields that a caller reads come first. A plan of several steps lists them.
fn sign_step(plan: Value, names: &[String]) -> Value {
    let Value::Object(mut fields) = plan else {
        return plan;
    };

    ["spec", "kind", "request"].iter().for_each(|key| {
        fields.shift_remove(*key);
    });

    let read_first: Vec<(String, Value)> =
        ["message", "transaction"].iter().filter_map(|key| fields.shift_remove_entry(*key)).collect();
    let name = names.first().cloned().unwrap_or_default();
    let packed = (names.len() > 1).then(|| ("steps".to_owned(), json!(names)));
    let named = [("name".to_owned(), Value::from(name)), ("signs".to_owned(), Value::from("transaction"))];

    Value::Object(named.into_iter().chain(packed).chain(read_first).chain(fields).collect())
}

fn sign(step: Value) -> Value {
    json!({ "kind": "sign", "land": "inOrder", "steps": [step] })
}

fn wait(name: &str, bound: &Bound) -> Value {
    json!({
        "kind": "wait",
        "step": name,
        "until": bound.json(),
        "message": bound.message.clone().unwrap_or_else(|| format!("step `{name}` waits for its condition")),
        "checkAfter": check_after(),
    })
}

fn landing_wait(name: &str, planned: &PlannedStep, expires: Expiry) -> Value {
    json!({
        "kind": "wait",
        "step": name,
        "until": { "landed": planned.signatures, "expires": { "blockHeight": expires.block_height.to_string() } },
        "message": format!("step `{name}` lands, or expires at block height {}", expires.block_height),
        "checkAfter": check_after(),
    })
}

fn done(steps: &Steps, progress: &Progress) -> Value {
    let last = steps.names().len().saturating_sub(1);
    let message = steps
        .condition(last, Which::Done)
        .and_then(|done| done.get("message"))
        .and_then(Value::as_str)
        .map(|template| Bindings { progress }.render(template))
        .unwrap_or_else(|| "every step landed".to_owned());

    json!({ "kind": "done", "message": message })
}

/// A `sign` says whether the caller calls `continue` after its transactions land. `next` comes first
/// and `progress` last, because the caller reads `next` and only sends `progress` back.
fn answer(progress: &Progress, list: &StepList<'_>, mut next: Value) -> Result<Value, ServiceError> {
    let pending_until = progress
        .steps
        .values()
        .filter_map(|record| record.planned.as_ref()?.expires)
        .map(|expires| expires.block_height)
        .max();

    if let Some(sign) = next.as_object_mut().filter(|next| next.get("kind").and_then(Value::as_str) == Some("sign")) {
        let first_step = sign.get("steps").and_then(Value::as_array).and_then(|steps| steps.first());
        let signs_text = first_step.and_then(|step| step.get("signs")).and_then(Value::as_str) == Some("text");
        let then = if signs_text { "continue" } else { list.then() };
        sign.insert("then".to_owned(), Value::from(then));
    }

    Ok(json!({
        "next": next,
        "steps": list.json(),
        "landed": landed::json(progress, list.names, list.current),
        "transactions": progress.steps.iter().filter_map(|(step, record)| {
            let planned = record.planned.as_ref()?;
            let signature = planned.signatures.first()?;
            Some(json!({ "step": step, "signature": signature }))
        }).collect::<Vec<_>>(),
        "pendingUntil": pending_until.map(|block_height| json!({ "blockHeight": block_height.to_string() })),
        "progress": progress.json()?,
    }))
}

/// The request's steps. A request of one intent whose implementation is a flow has the flow's steps.
async fn steps(service: &Service, progress: &Progress) -> Result<Steps, ServiceError> {
    let intents = progress.request.get("intents").and_then(Value::as_array).cloned().unwrap_or_default();
    let [intent] = intents.as_slice() else {
        return Ok(Steps::Single);
    };
    let Some(range) = intent.get("implementation").and_then(Value::as_str) else {
        return Ok(Steps::Single);
    };
    let id = range.split_once('@').map_or(range, |(id, _)| id);
    let Some(exact) = progress.pinned(id) else {
        return Ok(Steps::Single);
    };

    let pinned = IdRange::parse(exact).map_err(ServiceError::invalid_request)?;
    let published =
        crate::resources::version(&service.chain, IndexKey::implementation(&pinned.id), pinned.lowest).await?;

    match published.pointer("/document/recipe/kind").and_then(Value::as_str) {
        Some("flow") => {
            let listed = published.pointer("/document/recipe/steps").cloned().unwrap_or_default();
            let steps: Vec<FlowStep> = serde_json::from_value(listed)
                .map_err(|error| ServiceError::refused("flow", format!("the flow's steps do not read: {error}")))?;
            let object =
                |pointer: &str| published.pointer(pointer).and_then(Value::as_object).cloned().unwrap_or_default();
            let bytes = published
                .get("bytes")
                .and_then(Value::as_str)
                .and_then(|text| base64::engine::general_purpose::STANDARD.decode(text).ok())
                .ok_or_else(|| ServiceError::refused("flow", "the flow's document is not base64"))?;

            Ok(Steps::Flow(Flow {
                steps,
                outcomes: object("/document/recipe/outcomes"),
                events: object("/document/events"),
                bytes,
            }))
        }
        _ => Ok(Steps::Single),
    }
}

/// The exact version of each interface and implementation that the request and its flow name, so
/// that a new version cannot change a flow that has started.
async fn pins(service: &Service, progress: &Progress) -> Result<Vec<Pin>, ServiceError> {
    let intents = progress.request.get("intents").and_then(Value::as_array).cloned().unwrap_or_default();
    let ranges: Vec<(IndexKind, String)> = intents
        .iter()
        .flat_map(|intent| {
            [(IndexKind::Interface, intent.get("interface")), (IndexKind::Implementation, intent.get("implementation"))]
        })
        .filter_map(|(kind, range)| Some((kind, range?.as_str()?.to_owned())))
        .collect();
    let request_pins = exact_all(service, &ranges).await?;
    let ids = |pins: &[Pin]| pins.iter().map(|pin| pin.id.clone()).collect::<Vec<_>>();

    let pinned = Progress { pins: ids(&request_pins), ..progress.clone() };
    let Steps::Flow(flow) = steps(service, &pinned).await? else {
        return Ok(request_pins);
    };

    let step_ranges: Vec<(IndexKind, String)> = flow
        .steps
        .iter()
        .flat_map(|step| [Some(&step.intent), step.recover.as_ref()])
        .flatten()
        .flat_map(|intent| {
            [
                (IndexKind::Interface, Some(intent.interface.clone())),
                (IndexKind::Implementation, intent.implementation.clone()),
            ]
        })
        .filter_map(|(kind, range)| Some((kind, range?)))
        .collect();
    let step_pins = exact_all(service, &step_ranges).await?;

    check_step_tiers(&request_pins, &step_pins)?;
    guarantees::check_pinned(service, &request_pins, &step_pins).await?;

    Ok(request_pins.into_iter().chain(step_pins).collect())
}

/// One warning for each deprecated document that the request pins, with its replacement.
async fn deprecation_warnings(service: &Service, pins: &[Pin]) -> Result<Vec<String>, ServiceError> {
    let replacements: Vec<_> = pins.iter().filter_map(|pin| pin.deprecation?.replaced_by).collect();
    let ids = crate::resources::index_ids(&service.chain, &replacements).await?;

    Ok(pins
        .iter()
        .filter(|pin| pin.deprecation.is_some())
        .map(|pin| {
            let deprecation = crate::resources::deprecation_json(pin.deprecation, &ids);

            crate::resources::deprecation_warning(&pin.id, &deprecation)
        })
        .collect())
}

/// A flow's index entry holds the worst tier of its steps when it was published. A step version
/// published later above that tier is refused, so the interface's approval keeps its meaning.
fn check_step_tiers(request_pins: &[Pin], step_pins: &[Pin]) -> Result<(), ServiceError> {
    let flow = request_pins
        .iter()
        .find(|pin| pin.kind == IndexKind::Implementation)
        .ok_or_else(|| ServiceError::refused("flow", "the flow request names no implementation"))?;
    let above = step_pins.iter().find(|pin| pin.kind == IndexKind::Implementation && pin.tier > flow.tier);

    match above {
        Some(step) => Err(ServiceError::refused(
            "stepTier",
            format!("{} is tier {}, above the tier {} of the flow {}", step.id, step.tier, flow.tier, flow.id),
        )),
        None => Ok(()),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IndexKind {
    Interface,
    Implementation,
}

/// An exact version, such as `solana.org/privacyRings.private.shield@1.0.0`, its index entry's tier, and
/// the index's deprecation.
struct Pin {
    kind: IndexKind,
    id: String,
    tier: u8,
    deprecation: Option<sdp_intents_registry_client::Deprecation>,
}

/// The version that each range, such as `solana.org/privacyRings.private.shield@^1`, picks, from one read
/// of the indexes.
async fn exact_all(service: &Service, ranges: &[(IndexKind, String)]) -> Result<Vec<Pin>, ServiceError> {
    let parsed = ranges
        .iter()
        .map(|(kind, range)| Ok((*kind, IdRange::parse(range).map_err(ServiceError::invalid_request)?)))
        .collect::<Result<Vec<_>, ServiceError>>()?;
    let keys = parsed
        .iter()
        .map(|(kind, range)| match kind {
            IndexKind::Interface => IndexKey::interface(&range.id),
            IndexKind::Implementation => IndexKey::implementation(&range.id),
        })
        .collect();
    let indexes = Registry { chain: &service.chain }.indexes(keys).await?;

    parsed
        .into_iter()
        .zip(indexes)
        .map(|((kind, range), index)| {
            let view = index.view()?;
            let entry = pick(&view, &range)?;

            let id = format!("{}@{}", range.id, entry.version);

            Ok(Pin { kind, id, tier: entry.tier, deprecation: view.deprecation() })
        })
        .collect()
}

fn check_after() -> String {
    let now = SystemTime::now();

    iso_time(now.checked_add(CHECK_AFTER).unwrap_or(now))
}

/// `2026-11-14T20:00:00Z`.
fn iso_time(time: SystemTime) -> String {
    sdp_intents_planner::utc_time(time.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs()))
}

#[cfg(test)]
mod tests {
    use solana_rpc_client::mock_sender::MocksMap;
    use solana_rpc_client_api::request::RpcRequest;

    use super::*;
    use flow::ONLY_STEP;

    /// A search starts after the slot that the cluster gives the step's signature. A `progress` that
    /// claims an older slot, such as 0, cannot widen the search.
    #[tokio::test]
    async fn the_newest_landed_step_is_the_cluster_s_record_and_not_progress() {
        let signature = solana_signature::Signature::from([7; 64]).to_string();
        let status = json!({ "slot": 500, "confirmations": null, "err": null, "status": { "Ok": null }, "confirmationStatus": "confirmed" });
        let mocks: MocksMap =
            [(RpcRequest::GetSignatureStatuses, json!({ "context": { "slot": 600 }, "value": [status] }))]
                .into_iter()
                .collect();
        let service = crate::tests::service_with(mocks);
        let progress = Progress::read(Some(&json!({
            "v": VERSION,
            "request": {},
            "pins": [],
            "steps": { "request": {
                "planned": { "step": {}, "signatures": [signature] },
                "landed": { "signature": "forged", "slot": 0, "intents": [] },
            } },
        })))
        .unwrap();

        let outcomes = Outcomes::read(&service, &progress).await.unwrap();

        assert_eq!(outcomes.of("request"), Some(true));
        assert_eq!(outcomes.latest().map(Confirmed::slot), Some(500));
    }

    #[test]
    fn writes_a_utc_time() {
        assert_eq!(iso_time(UNIX_EPOCH + Duration::from_secs(1_794_686_400)), "2026-11-14T20:00:00Z");
    }

    #[test]
    fn the_only_step_of_a_request_is_named() {
        assert_eq!(Steps::Single.names(), vec![ONLY_STEP]);
    }

    #[test]
    fn reads_a_list_of_strings_and_refuses_any_other_entry() {
        assert_eq!(strings(Some(&json!(["a", "b"])), "signatures").unwrap(), ["a", "b"]);
        assert_eq!(strings(None, "signatures").unwrap(), Vec::<String>::new());
        assert!(strings(Some(&json!(["a", 1])), "signatures").is_err());
        assert!(strings(Some(&json!("a")), "signatures").is_err());
    }

    #[test]
    fn lists_each_steps_state_and_says_when_the_last_step_ends_the_request() {
        let names = ["shield".to_owned(), "transfer".to_owned()];
        let at = |current| StepList { names: &names, current, through: current, stopped: false };
        let first = at(0);
        let last = at(1);

        assert_eq!(
            first.json(),
            json!([{ "name": "shield", "state": "current" }, { "name": "transfer", "state": "pending" }])
        );
        assert_eq!(first.then(), "continue");
        assert_eq!(last.then(), "done");
        assert_eq!(at(2).json()[1]["state"], "done");

        let stopped = StepList::stopped(&names, 1);
        assert_eq!(
            stopped.json(),
            json!([{ "name": "shield", "state": "done" }, { "name": "transfer", "state": "stopped" }])
        );
        assert_eq!(stopped.then(), "done");
    }

    /// A bunker's text is never the last call: the caller sends its signature back for the
    /// transaction, even when that transaction ends the request.
    #[test]
    fn a_bunker_text_asks_the_caller_to_continue() {
        let names = ["1".to_owned()];
        let progress = Progress {
            v: VERSION,
            request: json!({}),
            pins: Vec::new(),
            steps: BTreeMap::new(),
            stopping: false,
            stopped: None,
            signer: None,
            wallet: None,
            execution: Execution::Wallet,
            searched: BTreeMap::new(),
            outcome: None,
        };
        let list = StepList::new(&progress, &names, 0);
        let answered = answer(&progress, &list, sign(text_step(json!({ "text": "transfer" }), &names))).unwrap();

        assert_eq!(answered.pointer("/next/then"), Some(&json!("continue")));
        assert_eq!(answered.pointer("/next/steps/0/signs"), Some(&json!("text")));
        assert_eq!(list.then(), "done");
    }

    #[test]
    fn the_request_names_a_wallet_by_its_vault() {
        let mut request = json!({ "kind": "plan", "wallet": { "type": "bunker", "address": "vault" } });
        let wallet = crate::wallets::take_wallet(&mut request).unwrap();
        assert_eq!(wallet, Some(crate::wallets::Wallet::Bunker { address: "vault".to_owned() }));
        assert_eq!(request, json!({ "kind": "plan" }));
        assert!(
            crate::wallets::take_wallet(&mut json!({ "wallet": { "type": "unknown", "address": "vault" } })).is_err()
        );
        assert!(crate::wallets::take_wallet(&mut json!({ "signer": { "bunker": "owner" } })).is_err());
    }

    /// One transaction packs both steps, so both are current, and the request ends when it lands.
    #[test]
    fn a_transaction_that_packs_the_last_step_ends_the_request() {
        let names = ["upgrade".to_owned(), "idl".to_owned()];
        let planned = PlannedStep { step: json!({ "name": "upgrade" }), expires: None, signatures: Vec::new() };
        let mut progress = Progress {
            v: VERSION,
            request: json!({}),
            pins: Vec::new(),
            steps: BTreeMap::new(),
            stopping: false,
            stopped: None,
            signer: None,
            wallet: None,
            execution: Execution::Wallet,
            searched: BTreeMap::new(),
            outcome: None,
        };
        names.iter().for_each(|name| progress.step(name).planned = Some(planned.clone()));
        let packed = StepList::new(&progress, &names, 0);

        assert_eq!(
            packed.json(),
            json!([{ "name": "upgrade", "state": "current" }, { "name": "idl", "state": "current" }])
        );
        assert_eq!(packed.then(), "done");

        record_signatures(&mut progress, &names, vec!["signature".to_owned()]);
        assert!(progress.steps.values().all(|record| record.planned.as_ref().unwrap().signatures == ["signature"]));

        progress.clear_planned("upgrade");
        assert!(progress.steps.values().all(|record| record.planned.is_none()));
    }

    fn pin(kind: IndexKind, id: &str, tier: u8) -> Pin {
        Pin { kind, id: id.to_owned(), tier, deprecation: None }
    }

    #[test]
    fn refuses_a_step_implementation_above_the_flows_tier() {
        let request =
            [pin(IndexKind::Interface, "o/token.transfer@1.0.0", 0), pin(IndexKind::Implementation, "o/flow@1.0.0", 2)];
        let within = [
            pin(IndexKind::Interface, "o/private.shield@1.0.0", 0),
            pin(IndexKind::Implementation, "o/shield@1.0.0", 2),
        ];
        let above = [pin(IndexKind::Implementation, "o/shield@1.1.0", 3)];

        assert!(check_step_tiers(&request, &within).is_ok());
        assert_eq!(check_step_tiers(&request, &above).unwrap_err().code, "stepTier");
    }
}
