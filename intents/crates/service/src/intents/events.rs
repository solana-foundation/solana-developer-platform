//! Event conditions and a flow's outcomes (`DESIGN.md`, 4.19). An event condition holds when a
//! transaction after the flow's newest landed step emitted an event that its filters match. The
//! service finds candidates in the transaction history of an address that the filters name.
//!
//! The history is offchain and the RPC keeps only part of it, so a search that does not reach its
//! bound says so, and the flow waits instead of taking the event as missing. Nothing here proves
//! anything onchain: each step's own transaction still bounds what moves.
//!
//! The bound is the newest landed step as the cluster's status read gives it, never a slot that
//! `progress` claims. One search reads at most [`SEARCH`]: a caller can pick a busy address, and
//! then only waits longer.

use serde_json::{json, Map, Value};

use sdp_intents_chain::{Confirmed, Freshness, SearchBound, SearchLimit};
use sdp_intents_client::json::from_base58;
use sdp_intents_compiler::{mint_decimals, IdRange, MintAccount};
use sdp_intents_engine::decode_event;
use sdp_intents_spec::{Address, BaseType, Implementation};

use super::conditions::Bound;
use super::flow::{Bindings, Flow};
use super::progress::Progress;
use crate::error::ServiceError;
use crate::registry::IndexKey;
use crate::Service;

/// Two pages of history and the transactions after the bound that one search reads. A flow with
/// two event outcomes runs two searches in a call, which `budgets::PLAN` covers.
const SEARCH: SearchLimit = SearchLimit { pages: 2, signatures: 20 };

/// What a search found: the first matching event after the bound, or nothing yet.
pub(super) enum Search {
    Found(MatchedEvent),
    NotYet {
        /// The newest signature that the search read, which the next search stops at.
        searched: Option<String>,
        /// The search reached its bound. Otherwise the RPC's history ended first.
        complete: bool,
    },
}

pub(super) struct MatchedEvent {
    index: u8,
    data: Vec<u8>,
    signature: String,
    slot: u64,
}

/// One event condition, with its values bound.
struct Wanted {
    index: u8,
    program: Address,
    filters: Vec<(String, Vec<u8>)>,
    address: Address,
}

/// Searches for the event that `bound` names, after `latest`, the chain's record of the flow's newest
/// landed step. `key` names the condition's search in `progress`.
pub(super) async fn search(
    service: &Service,
    flow: &Flow,
    bound: &Bound,
    progress: &Progress,
    latest: Option<&Confirmed>,
    key: &str,
) -> Result<Search, ServiceError> {
    let view = Implementation::parse(&flow.bytes).map_err(ServiceError::bad_document)?;
    let wanted = wanted(&view, flow, bound, progress)?;
    let Some(latest) = latest else {
        return Ok(Search::NotYet { searched: None, complete: false });
    };
    let after = SearchBound::after(latest, progress.searched.get(key).cloned());
    let found = service.chain.signatures_after(&wanted.address, &after, SEARCH).await?;
    let mut searched = after.searched().map(str::to_owned);

    for signature in &found.signatures {
        let Some(answer) = service.chain.landed_with_meta(signature).await? else {
            return Ok(Search::NotYet { searched, complete: false });
        };
        let transaction = crate::landed::read(&answer)?;
        let events = transaction.events_of(0..transaction.events.len());

        for event in events.iter().filter(|event| event.program == wanted.program) {
            let Some(decoded) = decode_event(&view, wanted.index, event.data).map_err(engine_error)? else { continue };
            let matches = wanted.filters.iter().try_fold(true, |matches, (path, value)| {
                Ok::<_, ServiceError>(
                    matches && decoded.field(path.as_bytes()).map_err(engine_error)?.bytes == value.as_slice(),
                )
            })?;

            if matches {
                return Ok(Search::Found(MatchedEvent {
                    index: wanted.index,
                    data: event.data.to_vec(),
                    signature: signature.clone(),
                    slot: transaction.slot,
                }));
            }
        }

        // RPC cut this transaction's logs, so the event can be in the part that it cut. Skipping the
        // transaction could pass over the one event that the flow waits for (F34).
        if transaction.logs_truncated {
            return Err(ServiceError::refused(
                "flow",
                format!("the logs of {signature} are truncated, so its events cannot be read"),
            ));
        }

        searched = Some(signature.clone());
    }

    Ok(Search::NotYet { searched, complete: found.complete })
}

/// The layout, the program, and the filters of the event, in borsh, and the first address filter,
/// whose history the search reads.
fn wanted(view: &Implementation<'_>, flow: &Flow, bound: &Bound, progress: &Progress) -> Result<Wanted, ServiceError> {
    let refused = |message: String| ServiceError::refused("flow", message);
    let name = bound
        .body
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| refused("an event condition names no event".to_owned()))?;
    let events = view.events().map_err(ServiceError::bad_document)?;
    let position = events.iter().position(|event| view.text(event.name).ok() == Some(name.as_bytes()));
    let (index, layout) = position
        .and_then(|position| Some((u8::try_from(position).ok()?, events.get(position)?)))
        .ok_or_else(|| refused(format!("the flow declares no event `{name}`")))?;

    let program_text =
        flow.events.get(name).and_then(|event| event.get("program")).and_then(Value::as_str).unwrap_or_default();
    let program = Bindings { progress }.value(program_text).and_then(|value| value.as_str().map(str::to_owned));
    let program = from_base58(program.as_deref().unwrap_or(program_text))
        .ok_or_else(|| refused(format!("the program of `{name}` is not an address")))?;

    let filters_json = bound.body.get("where").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut filters = Vec::new();
    let mut address = None;

    for (path, value) in &filters_json {
        let base = view.event_path_type(layout.fields, path.as_bytes()).map_err(ServiceError::bad_document)?;
        let bytes =
            encode(base, value).ok_or_else(|| refused(format!("`{value}` is not a value of the field `{path}`")))?;

        if base == BaseType::Address && address.is_none() {
            address = bytes.as_slice().try_into().ok().map(Address);
        }

        filters.push((path.clone(), bytes));
    }

    let address = address.ok_or_else(|| refused(format!("the condition on `{name}` filters no address field")))?;

    Ok(Wanted { index, program, filters, address })
}

impl MatchedEvent {
    /// The field at `path` as JSON: an address in base58, an integer in decimal, or a bool.
    fn value(&self, flow: &Flow, path: &str) -> Result<Value, ServiceError> {
        let view = Implementation::parse(&flow.bytes).map_err(ServiceError::bad_document)?;
        let decoded = decode_event(&view, self.index, &self.data)
            .map_err(engine_error)?
            .ok_or_else(|| ServiceError::refused("flow", "the matched event no longer decodes"))?;
        let field = decoded.field(path.as_bytes()).map_err(engine_error)?;

        scalar_json(field.base, field.bytes)
            .ok_or_else(|| ServiceError::refused("flow", format!("the event field `{path}` is not a scalar")))
    }

    /// The condition's message with each `{event.<path>}` in place.
    fn render(&self, flow: &Flow, message: &str) -> String {
        replace_references(message, "event", |path| self.value(flow, path).ok().map(|value| text(&value)))
    }
}

/// Whether an event condition holds, as `ready` or `done` of a step. A `ready` search keeps where it
/// stopped in `progress`.
pub(super) async fn holds(
    service: &Service,
    flow: &Flow,
    bound: &Bound,
    progress: &mut Progress,
    latest: Option<&Confirmed>,
    key: &str,
) -> Result<bool, ServiceError> {
    match search(service, flow, bound, progress, latest, key).await? {
        Search::Found(_) => Ok(true),
        Search::NotYet { searched, .. } => {
            if let Some(searched) = searched {
                progress.searched.insert(key.to_owned(), searched);
            }

            Ok(false)
        }
    }
}

/// After the last step, the first outcome whose condition holds ends the flow with its outputs, and
/// the flow waits while none holds. An outcome that a search found stays in `progress`.
pub(super) async fn outcome(
    service: &Service,
    flow: &Flow,
    progress: &mut Progress,
    latest: Option<&Confirmed>,
    step: &str,
) -> Result<Value, ServiceError> {
    if let Some(outcome) = &progress.outcome {
        return Ok(outcome.clone());
    }

    let mut waits = Map::new();
    let mut complete = true;

    for (name, body) in &flow.outcomes {
        let condition: Map<String, Value> = body
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| key.as_str() != "outputs")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let bound = Bound::new(&condition, &Bindings { progress })?;

        if bound.kind != "event" {
            if bound.holds(service).await? {
                let done = json!({ "kind": "done", "outcome": name, "outputs": {}, "message": bound.message.clone().unwrap_or_default() });
                progress.outcome = Some(done.clone());

                return Ok(done);
            }

            waits.insert(name.clone(), bound.json());
            continue;
        }

        let key = format!("outcome.{name}");

        match search(service, flow, &bound, progress, latest, &key).await? {
            Search::Found(event) => {
                let done = found_outcome(service, flow, progress, name, body, &bound, &event).await?;
                progress.outcome = Some(done.clone());

                return Ok(done);
            }
            Search::NotYet { searched, complete: reached } => {
                if let Some(searched) = searched {
                    progress.searched.insert(key, searched);
                }

                complete &= reached;
                waits.insert(name.clone(), bound.json());
            }
        }
    }

    let names: Vec<String> = waits.keys().map(|name| format!("`{name}`")).collect();
    let mut wait = json!({
        "kind": "wait",
        "step": step,
        "until": { "outcomes": waits },
        "message": format!("the flow waits until one outcome holds: {}", names.join(" or ")),
        "checkAfter": super::check_after(),
    });

    if let (false, Some(object)) = (complete, wait.as_object_mut()) {
        object.insert("history".to_owned(), Value::from("incomplete"));
    }

    Ok(wait)
}

/// `{ kind: "done", outcome, outputs, message, signature, slot }`. Each output is a field of the
/// event, and an output with an `amount` display reads as Solana RPC writes a token amount.
async fn found_outcome(
    service: &Service,
    flow: &Flow,
    progress: &Progress,
    name: &str,
    body: &Value,
    bound: &Bound,
    event: &MatchedEvent,
) -> Result<Value, ServiceError> {
    let displays = landed_displays(service, progress).await?;
    let mut outputs = Map::new();

    for (output, reference) in body.get("outputs").and_then(Value::as_object).into_iter().flatten() {
        let path = reference
            .as_str()
            .and_then(|text| text.strip_prefix("{event.")?.strip_suffix('}'))
            .ok_or_else(|| ServiceError::refused("flow", format!("the output `{output}` names no event field")))?;
        let value = event.value(flow, path)?;
        let amount = displays.iter().find(|(known, ..)| known == output);

        outputs.insert(
            output.clone(),
            match amount {
                Some((_, mint, decimals)) => json!({
                    "amount": text(&value),
                    "decimals": decimals,
                    "uiAmountString": sdp_intents_planner::with_decimals(text(&value), Some(*decimals)),
                    "mint": mint,
                }),
                None => value,
            },
        );
    }

    let message = event.render(flow, &bound.message.clone().unwrap_or_default());
    let message = replace_references(&message, "landed", |output| {
        outputs.get(output).map(|value| value.get("uiAmountString").map_or_else(|| text(value), text))
    });

    Ok(json!({
        "kind": "done",
        "outcome": name,
        "outputs": outputs,
        "message": message,
        "signature": event.signature,
        "slot": event.slot.to_string(),
    }))
}

/// Each landed output of the flow's interface with an `amount` display: its name, its mint, and the
/// mint's decimals.
async fn landed_displays(service: &Service, progress: &Progress) -> Result<Vec<(String, String, u8)>, ServiceError> {
    let range = progress.request.pointer("/intents/0/interface").and_then(Value::as_str).unwrap_or_default();
    let id = range.split_once('@').map_or(range, |(id, _)| id);
    let exact = progress.pinned(id).unwrap_or(range);
    let pinned = IdRange::parse(exact).map_err(ServiceError::invalid_request)?;
    let published = crate::resources::version(&service.chain, IndexKey::interface(&pinned.id), pinned.lowest).await?;
    let listed = published.pointer("/document/landedOutputs").and_then(Value::as_array).cloned().unwrap_or_default();

    let named: Vec<(String, String)> = listed
        .iter()
        .filter_map(|output| {
            let name = output.get("name")?.as_str()?.to_owned();
            let mint = output.pointer("/display/amount/mint")?.as_str()?;
            let mint = Bindings { progress }.value(mint)?.as_str()?.to_owned();

            Some((name, mint))
        })
        .collect();
    let addresses: Vec<Address> = named.iter().filter_map(|(_, mint)| from_base58(mint)).collect();

    if addresses.len() != named.len() || addresses.is_empty() {
        return Ok(Vec::new());
    }

    let accounts = service.chain.accounts(&addresses, Freshness::Published).await?;

    Ok(named
        .into_iter()
        .zip(addresses.iter().zip(accounts))
        .filter_map(|((name, mint), (address, account))| {
            let account = account.as_ref().map(|account| MintAccount { owner: &account.owner, data: &account.data });

            Some((name, mint, mint_decimals(address, account)?))
        })
        .collect())
}

/// `template` with each `{<scope>.<name>}` that `value` knows in place.
fn replace_references(template: &str, scope: &str, value: impl Fn(&str) -> Option<String>) -> String {
    let opening = format!("{{{scope}.");
    let mut rendered = String::with_capacity(template.len());
    let mut rest = template;

    while let Some(start) = rest.find(&opening) {
        let (before, from) = rest.split_at(start);
        rendered.push_str(before);
        let end = from.find('}').map_or(from.len(), |end| end.saturating_add(1));
        let (reference, after) = from.split_at(end);
        let name = reference.get(opening.len()..reference.len().saturating_sub(1)).unwrap_or_default();
        rendered.push_str(&value(name).unwrap_or_else(|| reference.to_owned()));
        rest = after;
    }

    rendered.push_str(rest);
    rendered
}

/// A filter's value in the borsh of its field.
fn encode(base: BaseType, value: &Value) -> Option<Vec<u8>> {
    let text = value.as_str();

    Some(match base {
        BaseType::Address | BaseType::Mint => from_base58(text?)?.0.to_vec(),
        BaseType::Bool => vec![u8::from(value.as_bool().or_else(|| text?.parse().ok())?)],
        BaseType::U8 => text?.parse::<u8>().ok()?.to_le_bytes().to_vec(),
        BaseType::U16 => text?.parse::<u16>().ok()?.to_le_bytes().to_vec(),
        BaseType::U32 => text?.parse::<u32>().ok()?.to_le_bytes().to_vec(),
        BaseType::U64 => text?.parse::<u64>().ok()?.to_le_bytes().to_vec(),
        BaseType::U128 => text?.parse::<u128>().ok()?.to_le_bytes().to_vec(),
        BaseType::I8 => text?.parse::<i8>().ok()?.to_le_bytes().to_vec(),
        BaseType::I16 => text?.parse::<i16>().ok()?.to_le_bytes().to_vec(),
        BaseType::I32 => text?.parse::<i32>().ok()?.to_le_bytes().to_vec(),
        BaseType::I64 => text?.parse::<i64>().ok()?.to_le_bytes().to_vec(),
        BaseType::I128 => text?.parse::<i128>().ok()?.to_le_bytes().to_vec(),
        BaseType::String | BaseType::Bytes | BaseType::Intent | BaseType::StatedIntent => return None,
    })
}

/// An address, a bool, or an integer as JSON. Text, bytes, and intents are no scalar.
fn scalar_json(base: BaseType, bytes: &[u8]) -> Option<Value> {
    let mut wide = [0u8; 16];
    let signed = matches!(base, BaseType::I8 | BaseType::I16 | BaseType::I32 | BaseType::I64 | BaseType::I128);
    let negative = signed && bytes.last().is_some_and(|byte| byte & 0x80 != 0);

    Some(match base {
        BaseType::Address | BaseType::Mint => Value::from(bs58::encode(bytes).into_string()),
        BaseType::Bool => Value::Bool(bytes.first() == Some(&1)),
        BaseType::String | BaseType::Bytes | BaseType::Intent | BaseType::StatedIntent => return None,
        BaseType::U8
        | BaseType::U16
        | BaseType::U32
        | BaseType::U64
        | BaseType::U128
        | BaseType::I8
        | BaseType::I16
        | BaseType::I32
        | BaseType::I64
        | BaseType::I128 => {
            wide.iter_mut().for_each(|byte| *byte = if negative { 0xff } else { 0 });
            wide.iter_mut().zip(bytes).for_each(|(wide, byte)| *wide = *byte);

            match negative {
                true => Value::from(i128::from_le_bytes(wide).to_string()),
                false => Value::from(u128::from_le_bytes(wide).to_string()),
            }
        }
    })
}

fn text(value: &Value) -> String {
    value.as_str().map_or_else(|| value.to_string(), str::to_owned)
}

fn engine_error(error: sdp_intents_engine::EngineError) -> ServiceError {
    ServiceError::refused("eventLayout", error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reference_of_one_scope_takes_its_value() {
        let rendered = replace_references("paid {landed.assetsPaid} to {inputs.owner}", "landed", |name| {
            (name == "assetsPaid").then(|| "2.5".to_owned())
        });

        assert_eq!(rendered, "paid 2.5 to {inputs.owner}");
    }

    #[test]
    fn a_filter_value_encodes_as_its_field() {
        let owner = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

        assert_eq!(encode(BaseType::U64, &json!("7")), Some(7u64.to_le_bytes().to_vec()));
        assert_eq!(encode(BaseType::Address, &json!(owner)).map(|bytes| bytes.len()), Some(32));
        assert_eq!(encode(BaseType::U8, &json!("300")), None);
        assert_eq!(scalar_json(BaseType::I64, &(-5i64).to_le_bytes()), Some(json!("-5")));
        assert_eq!(scalar_json(BaseType::U64, &5u64.to_le_bytes()), Some(json!("5")));
        assert_eq!(scalar_json(BaseType::String, b"5"), None);
    }
}
