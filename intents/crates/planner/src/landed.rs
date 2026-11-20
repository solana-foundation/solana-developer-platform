//! A landed transaction's events, attributed to its top-level instructions, and the landed outputs of
//! each intent that a plan holds (`DESIGN.md`, 4.1).
//!
//! An event counts only when the program that the layout names printed or emitted it. A log line
//! counts when the invocation stack shows that program at the top. An inner instruction counts when
//! it is Anchor's `emit_cpi`: the program invokes itself with the event tag, signed by its event
//! authority, which only the program can sign for. RPC truncates logs at 10 KB, and never inner
//! instructions.

use core::ops::Range;

use base64::Engine as _;
use serde_json::{json, Map, Value};

use sdp_intents_engine::{find_program_address, Absence, Emitted, Landed, Landing, Payers, Recipe, TokenBalance};
use sdp_intents_spec::{Address, Interface, ValueSource};

use crate::json::{base58, from_base58, hex};
use crate::PlanError;

/// Anchor's tag for an event that `emit_cpi` sends as instruction data, before the event.
const EVENT_IX_TAG: [u8; 8] = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
const EVENT_AUTHORITY_SEED: &[u8] = b"__event_authority";
const LOG_TRUNCATED: &str = "Log truncated";
const PROGRAM_DATA: &str = "Program data: ";

/// What a landed transaction shows: the events of each top-level instruction, every token balance,
/// and whether RPC cut its logs short.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LandedTransaction {
    pub slot: u64,
    pub block_time: Option<i64>,
    pub events: Vec<Vec<LandedEvent>>,
    pub balances: Vec<TokenBalance>,
    pub logs_truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LandedEvent {
    pub program: Address,
    pub data: Vec<u8>,
    pub from_log: bool,
}

/// The keys of a landed message and the program of each of its top-level instructions. A legacy or v0
/// message starts with the ComputeBudget instructions of its budget, which a plan's positions do not
/// count.
#[derive(Clone, Copy, Debug)]
pub struct LandedMessage<'a> {
    pub static_keys: &'a [Address],
    pub programs: &'a [Address],
}

/// One intent of a plan, as its JSON holds it: its documents, its outputs, and the positions of the
/// instructions that its recipe built.
#[derive(Clone, Debug)]
pub struct LandedIntent<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub span: Range<usize>,
    /// The transaction holds other intents too.
    pub shared: bool,
}

/// A landed output by name, and its value or why it has none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LandedOutput {
    pub name: String,
    pub value: Landed,
}

/// The mint of a landed output's `amount` display, which the caller reads the decimals of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LandedMint {
    pub output: u8,
    pub mint: Address,
}

impl LandedTransaction {
    /// `landed` is a `getTransaction` answer with its `meta`, of the transaction whose message is
    /// `message`. The events are by the plan's positions. A transaction that failed changed nothing,
    /// so it is refused.
    pub fn read(landed: &Value, message: LandedMessage<'_>) -> Result<Self, String> {
        let meta = landed.get("meta").filter(|meta| meta.is_object()).ok_or("the transaction has no `meta`")?;

        if !meta.get("err").is_none_or(Value::is_null) {
            return Err("the transaction failed".to_owned());
        }

        let keys = account_keys(meta, message.static_keys)?;
        let logs = strings(meta.get("logMessages"))?;
        let mut parsed = LogEvents::read(&logs);

        if !parsed.truncated && parsed.events.len() != message.programs.len() {
            return Err("the logs show another count of instructions than the message holds".to_owned());
        }

        parsed.events.resize(message.programs.len(), Vec::new());
        add_inner_events(&mut parsed.events, meta.get("innerInstructions"), &keys)?;
        let budget = message.programs.iter().take_while(|program| **program == crate::COMPUTE_BUDGET_PROGRAM).count();

        Ok(Self {
            slot: landed.get("slot").and_then(Value::as_u64).unwrap_or_default(),
            block_time: landed.get("blockTime").and_then(Value::as_i64),
            events: parsed.events.split_off(budget),
            balances: token_balances(meta, &keys)?,
            logs_truncated: parsed.truncated,
        })
    }

    /// The events of the top-level instructions at `span`, in order. Within one instruction, the
    /// log lines come before the inner instructions, which keeps their order for each kind.
    pub fn events_of(&self, span: Range<usize>) -> Vec<Emitted<'_>> {
        let instructions = self.events.get(span).unwrap_or_default();

        instructions
            .iter()
            .flatten()
            .map(|event| Emitted { program: event.program, data: &event.data, from_log: event.from_log })
            .collect()
    }
}

/// Each landed output of the intent's interface, in order.
pub fn landed_outputs(intent: &LandedIntent<'_>, landed: &LandedTransaction) -> Result<Vec<LandedOutput>, PlanError> {
    let recipe = recipe(intent)?;
    let events = landed.events_of(intent.span.clone());
    let landing = Landing {
        events: &events,
        balances: &landed.balances,
        logs_truncated: landed.logs_truncated,
        shared: intent.shared,
    };
    let interface = recipe.interface();

    interface
        .landed_outputs()?
        .iter()
        .zip(0u8..)
        .map(|(output, index)| {
            let name = String::from_utf8_lossy(interface.text(output.name)?).into_owned();

            Ok(LandedOutput { name, value: recipe.landed_output(intent.outputs, &landing, index)? })
        })
        .collect()
}

/// The mint of each landed output that has an `amount` display.
pub fn landed_mints(intent: &LandedIntent<'_>) -> Result<Vec<LandedMint>, PlanError> {
    let recipe = recipe(intent)?;
    let interface = recipe.interface();
    let outputs = crate::read_json::outputs_json(interface, intent.outputs)?;

    interface
        .landed_outputs()?
        .iter()
        .zip(0u8..)
        .filter_map(|(output, index)| Some((output.amount_mint().ok()?, index)))
        .filter(|(mint, _)| mint.source != ValueSource::None)
        .map(|(mint, index)| {
            // A landed output's mint is an input or an output of the interface. No other source names
            // an address that the signer's documents bind.
            let address = match mint.source {
                ValueSource::Input => input_address(&recipe, mint.index),
                ValueSource::Output => output_address(interface, &outputs, mint.index),
                ValueSource::None
                | ValueSource::Payer
                | ValueSource::Account
                | ValueSource::Address
                | ValueSource::Literal
                | ValueSource::Bumps
                | ValueSource::StepOutput
                | ValueSource::StepFact
                | ValueSource::IntentInterface
                | ValueSource::IntentImplementation
                | ValueSource::StatedBuild => None,
            };

            Ok(LandedMint { output: index, mint: address.ok_or(PlanError::ReadOutput(index))? })
        })
        .collect()
}

/// `{ "<name>": <value>, … }` for each value, and `{ "<name>": "<reason>" }` for each output with
/// none. An output with an `amount` display reads as Solana RPC writes a token amount.
pub fn landed_json(outputs: &[LandedOutput], interface: &Interface<'_>, amounts: &[(LandedMint, u8)]) -> Value {
    let values: Map<String, Value> = outputs
        .iter()
        .zip(0u8..)
        .filter_map(|(output, index)| match &output.value {
            Landed::Value(scalar) => {
                Some((output.name.clone(), value_json(interface, index, scalar.as_slice(), amounts)))
            }
            Landed::Absent(_) => None,
        })
        .collect();
    let absent: Map<String, Value> = outputs
        .iter()
        .filter_map(|output| match output.value {
            Landed::Absent(absence) => Some((output.name.clone(), Value::from(absence_text(absence)))),
            Landed::Value(_) => None,
        })
        .collect();

    json!({ "outputs": values, "absent": absent })
}

pub fn absence_text(absence: Absence) -> &'static str {
    match absence {
        Absence::Unbound => "unbound",
        Absence::NoEvent => "noEvent",
        Absence::Several => "several",
        Absence::Truncated => "truncated",
        Absence::NoBalance => "noBalance",
        Absence::Opposite => "opposite",
        Absence::Shared => "shared",
    }
}

fn value_json(interface: &Interface<'_>, index: u8, bytes: &[u8], amounts: &[(LandedMint, u8)]) -> Value {
    let value_type =
        interface.landed_outputs().ok().and_then(|outputs| outputs.get(usize::from(index))?.value_type().ok());
    let text = match (value_type.map(|value_type| value_type.base), bytes.len()) {
        (Some(sdp_intents_spec::BaseType::Bool), 1) => return Value::Bool(bytes.first() == Some(&1)),
        (Some(sdp_intents_spec::BaseType::Address | sdp_intents_spec::BaseType::Mint), 32) => {
            return Value::from(bs58::encode(bytes).into_string())
        }
        (_, len) if len <= 16 => {
            let mut wide = [0u8; 16];
            if let Some(low) = wide.get_mut(..len) {
                low.copy_from_slice(bytes);
            }

            u128::from_le_bytes(wide).to_string()
        }
        _ => return Value::from(hex(bytes)),
    };

    match amounts.iter().find(|(mint, _)| mint.output == index) {
        Some((mint, decimals)) => json!({
            "amount": text,
            "decimals": decimals,
            "uiAmountString": sdp_intents_render::with_decimals(text.clone(), Some(*decimals)),
            "mint": base58(&mint.mint),
        }),
        None => Value::from(text),
    }
}

/// A landed output reads no payer, so the recipe takes the zero address for both.
fn recipe<'a>(intent: &LandedIntent<'a>) -> Result<Recipe<'a>, PlanError> {
    const NO_PAYER: Address = Address([0; 32]);

    Ok(Recipe::parse(
        intent.interface,
        intent.implementation,
        intent.intent,
        Payers { fee: &NO_PAYER, rent: &NO_PAYER },
    )?)
}

fn input_address(recipe: &Recipe<'_>, index: u8) -> Option<Address> {
    let bytes = recipe.intent().input(index).ok()?;
    let bytes = match bytes.len() {
        33 => bytes.get(1..)?,
        _ => bytes,
    };

    bytes.try_into().ok().map(Address)
}

fn output_address(interface: &Interface<'_>, outputs: &Map<String, Value>, index: u8) -> Option<Address> {
    let output = interface.outputs().ok()?.get(usize::from(index))?;
    let name = core::str::from_utf8(interface.text(output.name).ok()?).ok()?;
    let text = outputs.get(name)?.as_str()?;

    from_base58(text)
}

/// The events that the logs show, for each top-level instruction.
struct LogEvents {
    events: Vec<Vec<LandedEvent>>,
    truncated: bool,
}

impl LogEvents {
    /// Walks the invocation stack. A line that the stack does not explain clears it, and the stack
    /// attributes no event until the next top-level invocation.
    fn read(logs: &[String]) -> Self {
        let mut events: Vec<Vec<LandedEvent>> = Vec::new();
        let mut stack: Vec<String> = Vec::new();
        let mut truncated = false;

        for line in logs {
            if line == LOG_TRUNCATED {
                truncated = true;
            } else if let Some((program, depth)) = invocation(line) {
                if depth == 1 {
                    events.push(Vec::new());
                    stack.clear();
                }

                match depth.checked_sub(1).filter(|earlier| *earlier <= stack.len()) {
                    Some(earlier) => {
                        stack.truncate(earlier);
                        stack.push(program.to_owned());
                    }
                    None => stack.clear(),
                }
            } else if let Some(program) = completion(line) {
                match stack.last().map(String::as_str) == Some(program) {
                    true => {
                        stack.pop();
                    }
                    false => stack.clear(),
                }
            } else if let Some(data) = line.strip_prefix(PROGRAM_DATA) {
                let event = stack.last().zip(address(stack.last().map(String::as_str))).map(|(_, program)| program);
                let decoded =
                    (!data.contains(' ')).then(|| base64::engine::general_purpose::STANDARD.decode(data).ok());

                if let (Some(program), Some(Some(data)), Some(instruction)) = (event, decoded, events.last_mut()) {
                    instruction.push(LandedEvent { program, data, from_log: true });
                }
            }
        }

        Self { events, truncated }
    }
}

/// `Program <id> invoke [<depth>]`.
fn invocation(line: &str) -> Option<(&str, usize)> {
    let rest = line.strip_prefix("Program ")?;
    let (program, depth) = rest.split_once(" invoke [")?;

    Some((program, depth.strip_suffix(']')?.parse().ok()?))
}

/// `Program <id> success`, or `Program <id> failed: …`.
fn completion(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("Program ")?;

    rest.strip_suffix(" success").or_else(|| rest.split_once(" failed: ").map(|(program, _)| program))
}

fn address(text: Option<&str>) -> Option<Address> {
    from_base58(text?)
}

/// Each `emit_cpi` event: an inner instruction of a program to itself, with the event tag, whose
/// first account is the program's event authority.
fn add_inner_events(events: &mut Vec<Vec<LandedEvent>>, inner: Option<&Value>, keys: &[Address]) -> Result<(), String> {
    let groups = match inner {
        None | Some(Value::Null) => return Ok(()),
        Some(groups) => groups.as_array().ok_or("`innerInstructions` is not a list")?,
    };

    for group in groups {
        let index = group.get("index").and_then(Value::as_u64).ok_or("an inner instruction group has no `index`")?;
        let index = usize::try_from(index).map_err(|_| "an inner instruction group's `index` is too large")?;

        if events.len() <= index {
            events.resize(index.saturating_add(1), Vec::new());
        }

        let instructions =
            group.get("instructions").and_then(Value::as_array).ok_or("a group has no `instructions`")?;
        let found: Vec<LandedEvent> =
            instructions.iter().filter_map(|instruction| inner_event(instruction, keys)).collect();
        events.get_mut(index).ok_or("no such instruction")?.extend(found);
    }

    Ok(())
}

fn inner_event(instruction: &Value, keys: &[Address]) -> Option<LandedEvent> {
    let key = |index: &Value| keys.get(usize::try_from(index.as_u64()?).ok()?).copied();
    let program = key(instruction.get("programIdIndex")?)?;
    let authority = key(instruction.get("accounts")?.as_array()?.first()?)?;
    let data = bs58::decode(instruction.get("data")?.as_str()?).into_vec().ok()?;
    let event = data.strip_prefix(EVENT_IX_TAG.as_slice())?;

    (find_program_address(&[EVENT_AUTHORITY_SEED], &program)? == authority).then(|| LandedEvent {
        program,
        data: event.to_vec(),
        from_log: false,
    })
}

/// The static keys, then the addresses that the lookup tables loaded, writable first.
fn account_keys(meta: &Value, static_keys: &[Address]) -> Result<Vec<Address>, String> {
    let loaded = |kind: &str| -> Result<Vec<Address>, String> {
        strings(meta.pointer(&format!("/loadedAddresses/{kind}")))?
            .iter()
            .map(|text| address(Some(text)).ok_or_else(|| format!("`{text}` is not an address")))
            .collect()
    };

    Ok([static_keys.to_vec(), loaded("writable")?, loaded("readonly")?].concat())
}

/// One balance for each token account in either list. An account missing from one list held
/// nothing then.
fn token_balances(meta: &Value, keys: &[Address]) -> Result<Vec<TokenBalance>, String> {
    let entries = |key: &str| -> Result<Vec<(usize, Address, Address, u64)>, String> {
        let listed = match meta.get(key) {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(listed) => listed.as_array().ok_or_else(|| format!("`{key}` is not a list"))?,
        };

        listed
            .iter()
            .map(|entry| {
                let index =
                    entry.get("accountIndex").and_then(Value::as_u64).and_then(|index| usize::try_from(index).ok());
                let owner = address(entry.get("owner").and_then(Value::as_str));
                let mint = address(entry.get("mint").and_then(Value::as_str));
                let amount =
                    entry.pointer("/uiTokenAmount/amount").and_then(Value::as_str).and_then(|text| text.parse().ok());

                match (index, owner, mint, amount) {
                    (Some(index), Some(owner), Some(mint), Some(amount)) => Ok((index, owner, mint, amount)),
                    _ => Err(format!("an entry of `{key}` does not read")),
                }
            })
            .collect()
    };
    let (before, after) = (entries("preTokenBalances")?, entries("postTokenBalances")?);
    let mut accounts: Vec<usize> = before.iter().chain(&after).map(|(index, ..)| *index).collect();
    accounts.sort_unstable();
    accounts.dedup();

    accounts
        .into_iter()
        .map(|account| {
            let find =
                |list: &[(usize, Address, Address, u64)]| list.iter().find(|(index, ..)| *index == account).copied();
            let (first, last) = (find(&before), find(&after));
            let (_, owner, mint, _) = first.or(last).ok_or("no such account")?;

            if account >= keys.len() {
                return Err(format!("a token balance names account {account}, which the transaction does not have"));
            }

            Ok(TokenBalance {
                owner,
                mint,
                before: first.map_or(0, |(.., amount)| amount),
                after: last.map_or(0, |(.., amount)| amount),
            })
        })
        .collect()
}

fn strings(listed: Option<&Value>) -> Result<Vec<String>, String> {
    match listed {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or_else(|| "a log line is not a string".to_owned()))
            .collect(),
        Some(_) => Err("a list of strings is something else".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASTRA: &str = "9WUyNREiPDMgwMh5Gt81Fd3JpiCKxpjZ5Dpq9Bo1RhMV";
    const OTHER: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

    fn data_line(bytes: &[u8]) -> String {
        format!("{PROGRAM_DATA}{}", base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    /// A log line counts for the program at the top of the stack, so an event that another program
    /// printed inside the call is that program's.
    #[test]
    fn a_log_event_belongs_to_the_program_that_printed_it() {
        let logs: Vec<String> = [
            format!("Program {OTHER} invoke [1]"),
            data_line(&[1]),
            format!("Program {OTHER} success"),
            format!("Program {HASTRA} invoke [1]"),
            data_line(&[2]),
            format!("Program {OTHER} invoke [2]"),
            data_line(&[3]),
            format!("Program {OTHER} success"),
            data_line(&[4]),
            format!("Program {HASTRA} success"),
        ]
        .into();
        let parsed = LogEvents::read(&logs);
        let of = |instruction: usize| -> Vec<(String, Vec<u8>)> {
            parsed.events[instruction].iter().map(|event| (base58(&event.program), event.data.clone())).collect()
        };

        assert_eq!(of(0), [(OTHER.to_owned(), vec![1])]);
        assert_eq!(of(1), [(HASTRA.to_owned(), vec![2]), (OTHER.to_owned(), vec![3]), (HASTRA.to_owned(), vec![4])]);
        assert!(!parsed.truncated);
    }

    /// A completion that does not match the stack clears it, so no later line is attributed until
    /// the next top-level instruction.
    #[test]
    fn a_stack_that_does_not_add_up_attributes_nothing() {
        let logs: Vec<String> = [
            format!("Program {HASTRA} invoke [1]"),
            format!("Program {OTHER} success"),
            data_line(&[2]),
            format!("Program {HASTRA} invoke [3]"),
            data_line(&[3]),
            LOG_TRUNCATED.to_owned(),
        ]
        .into();
        let parsed = LogEvents::read(&logs);

        assert!(parsed.events[0].is_empty());
        assert!(parsed.truncated);
    }

    #[test]
    fn an_emit_cpi_event_needs_the_programs_event_authority() {
        let program = address(Some(HASTRA)).unwrap();
        let authority = find_program_address(&[EVENT_AUTHORITY_SEED], &program).unwrap();
        let keys = [Address([9; 32]), program, authority];
        let data = bs58::encode([&EVENT_IX_TAG[..], &[7, 7]].concat()).into_string();
        let inner = |accounts: Value| json!([{ "index": 1, "instructions": [{ "programIdIndex": 1, "accounts": accounts, "data": data }] }]);

        let mut events = Vec::new();
        add_inner_events(&mut events, Some(&inner(json!([2]))), &keys).unwrap();
        assert_eq!(events[1], [LandedEvent { program, data: vec![7, 7], from_log: false }]);

        let mut forged = Vec::new();
        add_inner_events(&mut forged, Some(&inner(json!([0]))), &keys).unwrap();
        assert!(forged.iter().all(Vec::is_empty));
    }

    #[test]
    fn a_token_balance_starts_and_ends_at_zero_when_its_account_does_not_exist() {
        let owner = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
        let mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        let entry = |index: u64, amount: &str| json!({ "accountIndex": index, "owner": owner, "mint": mint, "uiTokenAmount": { "amount": amount } });
        let meta =
            json!({ "preTokenBalances": [entry(1, "500")], "postTokenBalances": [entry(1, "200"), entry(2, "40")] });
        let keys = [Address([1; 32]), Address([2; 32]), Address([3; 32])];
        let balances = token_balances(&meta, &keys).unwrap();

        assert_eq!(
            balances.iter().map(|balance| (balance.before, balance.after)).collect::<Vec<_>>(),
            [(500, 200), (0, 40)]
        );
    }

    #[test]
    fn a_failed_transaction_lands_nothing() {
        let landed = json!({ "slot": 1, "meta": { "err": { "InstructionError": [0, "Custom"] } } });
        let message = LandedMessage { static_keys: &[], programs: &[] };

        assert_eq!(LandedTransaction::read(&landed, message), Err("the transaction failed".to_owned()));
    }

    /// A plan's positions do not count the ComputeBudget instructions that a legacy message starts
    /// with.
    #[test]
    fn the_events_are_by_the_plans_positions() {
        let program = address(Some(HASTRA)).unwrap();
        let logs = [
            format!("Program {} invoke [1]", base58(&crate::COMPUTE_BUDGET_PROGRAM)),
            format!("Program {} success", base58(&crate::COMPUTE_BUDGET_PROGRAM)),
            format!("Program {HASTRA} invoke [1]"),
            data_line(&[5]),
            format!("Program {HASTRA} success"),
        ];
        let landed = json!({ "slot": 9, "meta": { "err": null, "logMessages": logs } });
        let programs = [crate::COMPUTE_BUDGET_PROGRAM, program];
        let read =
            LandedTransaction::read(&landed, LandedMessage { static_keys: &programs, programs: &programs }).unwrap();

        assert_eq!(read.events, [vec![LandedEvent { program, data: vec![5], from_log: true }]]);

        let missing = LandedMessage { static_keys: &programs, programs: &programs[..1] };
        assert!(LandedTransaction::read(&landed, missing).is_err());
    }
}
