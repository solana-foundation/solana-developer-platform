//! What an intent reports after its transaction lands (`DESIGN.md`, 4.1): each landed output, from
//! the events of the intent's own instructions or from the change of a token balance.
//!
//! The caller reads the landed transaction and attributes each event to the instruction that it
//! came from, and to the program that printed or emitted it. This module matches the events to the
//! implementation's layouts and computes each value. A landed output is an accounting value that no
//! check bounds, so a missing event leaves it absent, never zero.

use sdp_intents_spec::wire::EventV1;
use sdp_intents_spec::{Address, BaseType, EventType, Implementation, LandedSource, SpecError, ValueRef, ValueSource};

use crate::borsh::integer_width;
use crate::conditions::{ConditionValues, Table};
use crate::{EngineError, Recipe};

const LENGTH_PREFIX: usize = 4;
const ADDRESS_LEN: usize = 32;

/// An event in a landed transaction: the program that printed it, by the invocation stack, or that
/// emitted it through an inner instruction, and its discriminator and borsh body.
#[derive(Clone, Copy, Debug)]
pub struct Emitted<'d> {
    pub program: Address,
    pub data: &'d [u8],
    /// The event came from a log line, which RPC truncates. An inner instruction is never truncated.
    pub from_log: bool,
}

/// One token account's balance before and after the transaction. A created account starts at zero,
/// and a closed one ends at zero.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenBalance {
    pub owner: Address,
    pub mint: Address,
    pub before: u64,
    pub after: u64,
}

/// What one intent's landed transaction shows.
#[derive(Clone, Copy, Debug)]
pub struct Landing<'l, 'd> {
    /// The events of the intent's own instructions, in order.
    pub events: &'l [Emitted<'d>],
    /// Every token balance of the transaction.
    pub balances: &'l [TokenBalance],
    /// RPC cut the logs short, so a log-line event can be missing.
    pub logs_truncated: bool,
    /// The transaction holds other intents too, so a balance change is not this intent's alone.
    pub shared: bool,
}

/// A landed output's value, or why it has none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Landed {
    Value(Scalar),
    Absent(Absence),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Absence {
    /// The implementation binds nothing to the output.
    Unbound,
    /// No event of the layout came from the intent's instructions.
    NoEvent,
    /// More than one event matched a binding that reads one.
    Several,
    /// RPC cut the logs short, and the binding read a log-line event or found none.
    Truncated,
    /// No token account of the owner and the mint is in the transaction.
    NoBalance,
    /// The balance moved the other way.
    Opposite,
    /// Other intents share the transaction, so its balance change is not the intent's.
    Shared,
}

/// A scalar of fixed size in borsh: an integer, a bool, or an address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scalar {
    bytes: [u8; ADDRESS_LEN],
    len: u8,
}

impl Scalar {
    pub fn as_slice(&self) -> &[u8] {
        self.bytes.get(..usize::from(self.len)).unwrap_or_default()
    }

    fn of(bytes: &[u8]) -> Result<Self, EngineError> {
        let mut scalar =
            Self { bytes: [0; ADDRESS_LEN], len: u8::try_from(bytes.len()).map_err(|_| EngineError::EventLayout)? };
        scalar.bytes.get_mut(..bytes.len()).ok_or(EngineError::EventLayout)?.copy_from_slice(bytes);

        Ok(scalar)
    }

    /// An unsigned integer of `width` bytes, or an overflow.
    fn integer(value: u128, width: usize) -> Result<Self, EngineError> {
        let bytes = value.to_le_bytes();
        let (low, high) = bytes.split_at_checked(width).ok_or(EngineError::LandedOverflow)?;

        match high.iter().all(|byte| *byte == 0) {
            true => Self::of(low),
            false => Err(EngineError::LandedOverflow),
        }
    }
}

/// An event whose body fits its layout exactly.
#[derive(Clone, Copy)]
pub struct DecodedEvent<'i, 'd> {
    implementation: Implementation<'i>,
    event: &'i EventV1,
    body: &'d [u8],
}

/// A scalar field of an event, in borsh.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EventField<'d> {
    pub base: BaseType,
    pub bytes: &'d [u8],
}

/// The event of layout `index` in `data`, or `None` when its discriminator is another's. A body that
/// does not fit the layout whole is an error, because a program that changed its layout must not
/// be read with the old one.
pub fn decode_event<'i, 'd>(
    implementation: &Implementation<'i>,
    index: u8,
    data: &'d [u8],
) -> Result<Option<DecodedEvent<'i, 'd>>, EngineError> {
    let event = implementation.events()?.get(usize::from(index)).ok_or(SpecError::BadIndex)?;
    let Some(body) = data.strip_prefix(event.discriminator.as_slice()) else { return Ok(None) };
    let layout = Layout { implementation: *implementation };

    match layout.skip_fields(event.fields, body)? {
        [] => Ok(Some(DecodedEvent { implementation: *implementation, event, body })),
        _ => Err(EngineError::EventLayout),
    }
}

impl<'d> DecodedEvent<'_, 'd> {
    /// The field at `path`, such as `amounts.shares`. Only a scalar of fixed size has a value here.
    pub fn field(&self, path: &[u8]) -> Result<EventField<'d>, EngineError> {
        let layout = Layout { implementation: self.implementation };
        let mut fields = self.event.fields;
        let mut rest = self.body;
        let mut segments = path.split(|byte| *byte == b'.').peekable();

        while let Some(segment) = segments.next() {
            let (position, field) = self.implementation.event_field(fields, segment)?;
            let earlier = self.implementation.event_fields(fields)?.get(..position).ok_or(SpecError::OutOfBounds)?;
            rest = earlier.iter().try_fold(rest, |rest, earlier| layout.skip(earlier.field_type, rest))?;

            match (self.implementation.event_type(field.field_type)?, segments.peek()) {
                (EventType::Scalar(base), None) => {
                    let len = fixed_len(base).ok_or(EngineError::EventLayout)?;

                    return Ok(EventField { base, bytes: rest.get(..len).ok_or(EngineError::EventLayout)? });
                }
                (EventType::Struct(inner), Some(_)) => fields = inner,
                _ => return Err(EngineError::EventLayout),
            }
        }

        Err(EngineError::EventLayout)
    }

    /// The fields at the paths that `paths` joins with `+`, added up as unsigned integers.
    fn sum(&self, paths: &[u8]) -> Result<u128, EngineError> {
        paths.split(|byte| *byte == sdp_intents_spec::PATH_SEPARATOR).try_fold(0u128, |sum, path| {
            sum.checked_add(unsigned(self.field(path)?)?).ok_or(EngineError::LandedOverflow)
        })
    }
}

impl<'a> Recipe<'a> {
    /// Landed output `index` of the interface. `outputs` holds the plan's outputs in borsh, which a
    /// balance can name.
    pub fn landed_output(&self, outputs: &[u8], landing: &Landing<'_, '_>, index: u8) -> Result<Landed, EngineError> {
        let output = self.interface().landed_outputs()?.get(usize::from(index)).ok_or(SpecError::BadIndex)?;
        let value_type = output.value_type()?;
        let binding = self.implementation().landed()?.iter().find(|binding| binding.output == index);
        let Some(binding) = binding else { return Ok(Landed::Absent(Absence::Unbound)) };
        let width = || integer_width(value_type.base).ok_or(EngineError::BadCondition);

        match binding.source()? {
            LandedSource::Field { event, path } => {
                let paths = self.implementation().text(path)?;
                let matched = self.matching(landing, event)?;

                match (matched.count, matched.first) {
                    (0, _) => Ok(Landed::Absent(matched.absence(landing))),
                    (1, Some(first)) if paths.contains(&sdp_intents_spec::PATH_SEPARATOR) => {
                        Ok(Landed::Value(Scalar::integer(first.sum(paths)?, width()?)?))
                    }
                    (1, Some(first)) => Ok(Landed::Value(Scalar::of(first.field(paths)?.bytes)?)),
                    _ => Ok(Landed::Absent(Absence::Several)),
                }
            }
            LandedSource::Sum { event, path } => {
                let paths = self.implementation().text(path)?;
                let matched = self.matching(landing, event)?;

                if matched.count == 0 || matched.truncated {
                    return Ok(Landed::Absent(matched.absence(landing)));
                }

                let total = self.events(landing, event).try_fold(0u128, |total, decoded| {
                    total.checked_add(decoded?.sum(paths)?).ok_or(EngineError::LandedOverflow)
                })?;

                Ok(Landed::Value(Scalar::integer(total, width()?)?))
            }
            LandedSource::Count { event } => {
                let matched = self.matching(landing, event)?;

                match matched.count == 0 || matched.truncated {
                    true => Ok(Landed::Absent(matched.absence(landing))),
                    false => Ok(Landed::Value(Scalar::integer(u128::from(matched.count), width()?)?)),
                }
            }
            LandedSource::Increase { owner, mint } => {
                self.balance_change(outputs, landing, [owner, mint], width()?, true)
            }
            LandedSource::Decrease { owner, mint } => {
                self.balance_change(outputs, landing, [owner, mint], width()?, false)
            }
        }
    }

    /// How many of the intent's events match layout `event`, and the first of them. A truncated log
    /// leaves the count unknown unless every match came from an inner instruction.
    fn matching<'d>(&self, landing: &Landing<'_, 'd>, event: u8) -> Result<Matched<'a, 'd>, EngineError> {
        let mut matched = Matched { count: 0, first: None, truncated: false };

        for (decoded, from_log) in self.events_with_source(landing, event) {
            let decoded = decoded?;
            matched.count = matched.count.saturating_add(1);
            matched.truncated |= landing.logs_truncated && from_log;
            matched.first = matched.first.or(Some(decoded));
        }

        Ok(matched)
    }

    fn events<'s, 'd>(
        &'s self,
        landing: &'s Landing<'_, 'd>,
        event: u8,
    ) -> impl Iterator<Item = Result<DecodedEvent<'a, 'd>, EngineError>> + 's {
        self.events_with_source(landing, event).map(|(decoded, _)| decoded)
    }

    /// Each event of layout `event` that its program printed or emitted.
    fn events_with_source<'s, 'd>(
        &'s self,
        landing: &'s Landing<'_, 'd>,
        event: u8,
    ) -> impl Iterator<Item = (Result<DecodedEvent<'a, 'd>, EngineError>, bool)> + 's {
        let program = self.event_program(event);
        let implementation = *self.implementation();

        landing.events.iter().filter_map(move |emitted| {
            let program = match &program {
                Ok(program) => program,
                Err(error) => return Some((Err(*error), emitted.from_log)),
            };

            if emitted.program != *program {
                return None;
            }

            decode_event(&implementation, event, emitted.data).transpose().map(|decoded| (decoded, emitted.from_log))
        })
    }

    fn event_program(&self, event: u8) -> Result<Address, EngineError> {
        let layout = self.implementation().events()?.get(usize::from(event)).ok_or(SpecError::BadIndex)?;
        let values = ConditionValues { recipe: self, outputs: &[] };

        values.address(ValueRef::try_from(layout.program)?, Table::Implementation)
    }

    fn balance_change(
        &self,
        outputs: &[u8],
        landing: &Landing<'_, '_>,
        [owner, mint]: [ValueRef; 2],
        width: usize,
        increase: bool,
    ) -> Result<Landed, EngineError> {
        if landing.shared {
            return Ok(Landed::Absent(Absence::Shared));
        }

        let values = ConditionValues { recipe: self, outputs };
        let (owner, mint) = (balance_address(&values, owner)?, balance_address(&values, mint)?);
        let accounts = landing.balances.iter().filter(|balance| balance.owner == owner && balance.mint == mint);
        let (count, before, after) = accounts.fold((0usize, 0u128, 0u128), |(count, before, after), balance| {
            (
                count.saturating_add(1),
                before.saturating_add(u128::from(balance.before)),
                after.saturating_add(u128::from(balance.after)),
            )
        });
        let change = match increase {
            true => after.checked_sub(before),
            false => before.checked_sub(after),
        };

        match (count, change) {
            (0, _) => Ok(Landed::Absent(Absence::NoBalance)),
            (_, None) => Ok(Landed::Absent(Absence::Opposite)),
            (_, Some(change)) => Ok(Landed::Value(Scalar::integer(change, width)?)),
        }
    }
}

struct Matched<'i, 'd> {
    count: u32,
    first: Option<DecodedEvent<'i, 'd>>,
    truncated: bool,
}

impl Matched<'_, '_> {
    fn absence(&self, landing: &Landing<'_, '_>) -> Absence {
        match self.truncated || (self.count == 0 && landing.logs_truncated) {
            true => Absence::Truncated,
            false => Absence::NoEvent,
        }
    }
}

/// An input, an output, or an address of the implementation.
fn balance_address(values: &ConditionValues<'_, '_>, value: ValueRef) -> Result<Address, EngineError> {
    match value.source {
        ValueSource::Input | ValueSource::Output | ValueSource::Address => values.address(value, Table::Implementation),
        _ => Err(EngineError::BadCondition),
    }
}

fn unsigned(field: EventField<'_>) -> Result<u128, EngineError> {
    let width = integer_width(field.base).ok_or(EngineError::EventLayout)?;

    if crate::borsh::is_signed(field.base) || field.bytes.len() != width {
        return Err(EngineError::EventLayout);
    }

    let mut wide = [0u8; 16];
    wide.get_mut(..width).ok_or(EngineError::EventLayout)?.copy_from_slice(field.bytes);

    Ok(u128::from_le_bytes(wide))
}

fn fixed_len(base: BaseType) -> Option<usize> {
    match base {
        BaseType::Bool => Some(1),
        BaseType::Address | BaseType::Mint => Some(ADDRESS_LEN),
        integer => integer_width(integer),
    }
}

/// Walks borsh bytes by an event layout. Each type names only types before it, so the walk ends.
#[derive(Clone, Copy)]
struct Layout<'i> {
    implementation: Implementation<'i>,
}

impl Layout<'_> {
    fn skip_fields<'d>(
        &self,
        fields: sdp_intents_spec::wire::RangeV1,
        bytes: &'d [u8],
    ) -> Result<&'d [u8], EngineError> {
        self.implementation
            .event_fields(fields)?
            .iter()
            .try_fold(bytes, |rest, field| self.skip(field.field_type, rest))
    }

    /// The bytes after one value of type `index`.
    fn skip<'d>(&self, index: u8, bytes: &'d [u8]) -> Result<&'d [u8], EngineError> {
        match self.implementation.event_type(index)? {
            EventType::Scalar(BaseType::Bool) => match bytes.split_first() {
                Some((0 | 1, rest)) => Ok(rest),
                _ => Err(EngineError::EventLayout),
            },
            EventType::Scalar(BaseType::String | BaseType::Bytes) => {
                let (count, rest) = length(bytes)?;

                rest.get(count..).ok_or(EngineError::EventLayout)
            }
            EventType::Scalar(base) => {
                let len = fixed_len(base).ok_or(EngineError::EventLayout)?;

                bytes.get(len..).ok_or(EngineError::EventLayout)
            }
            EventType::Option(element) => match bytes.split_first() {
                Some((0, rest)) => Ok(rest),
                Some((1, rest)) => self.skip(element, rest),
                _ => Err(EngineError::EventLayout),
            },
            EventType::Array { element, len } => self.repeat(element, usize::from(len), bytes),
            EventType::Vec(element) => {
                let (count, rest) = length(bytes)?;

                self.repeat(element, count, rest)
            }
            EventType::Struct(fields) => self.skip_fields(fields, bytes),
        }
    }

    /// `count` values of type `element`. An element of no bytes, such as a struct with no fields,
    /// takes none however many there are, so the walk stops after the first.
    fn repeat<'d>(&self, element: u8, count: usize, bytes: &'d [u8]) -> Result<&'d [u8], EngineError> {
        let mut rest = bytes;

        for _ in 0..count {
            let after = self.skip(element, rest)?;

            if after.len() == rest.len() {
                return Ok(after);
            }

            rest = after;
        }

        Ok(rest)
    }
}

fn length(bytes: &[u8]) -> Result<(usize, &[u8]), EngineError> {
    let (prefix, rest) = bytes.split_first_chunk::<LENGTH_PREFIX>().ok_or(EngineError::EventLayout)?;
    let count = usize::try_from(u32::from_le_bytes(*prefix)).map_err(|_| EngineError::EventLayout)?;

    Ok((count, rest))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{address, FROM, USDC};
    use crate::Payers;
    use sdp_intents_compiler::Catalog;

    const WITHDRAW: &str = include_str!("../../../definitions/solana.org/interfaces/vault.withdraw/1.0.0.json");
    const KAMINO_WITHDRAW: &str =
        include_str!("../../../definitions/solana.org/implementations/kamino-withdraw/1.0.0.json");
    const KVAULT: &str = "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd";
    const VAULT: &str = "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E";
    const SHARE_MINT: &str = "7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS";

    struct Documents {
        interface: Vec<u8>,
        implementation: Vec<u8>,
        intent: Vec<u8>,
        payer: Address,
    }

    fn documents() -> Documents {
        let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
        let interface = catalog.compile_interface(WITHDRAW).unwrap().bytes.clone();
        let implementation = catalog.compile_implementation(KAMINO_WITHDRAW).unwrap().bytes.clone();
        let intent = format!(
            r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/vault.withdraw@^1",
                 "implementation": "solana.org/kamino-withdraw@^1",
                 "inputs": {{ "owner": "{FROM}", "vault": "{VAULT}", "asset": "{USDC}", "shares": "100", "minAmount": "90" }} }}"#
        );
        let intent = catalog.compile_intent(&intent).unwrap().bytes;

        Documents { interface, implementation, intent, payer: address(FROM) }
    }

    impl Documents {
        fn recipe(&self) -> Recipe<'_> {
            let payers = Payers { fee: &self.payer, rent: &self.payer };

            Recipe::parse(&self.interface, &self.implementation, &self.intent, payers).unwrap()
        }
    }

    /// `WithdrawResultEvent` in borsh, after Anchor's discriminator.
    fn withdraw_event(shares: u64, available: u64, disinvested: u64, from_reserve: u64) -> Vec<u8> {
        let discriminator = [0x14, 0xbf, 0x0f, 0xe7, 0xc4, 0x31, 0x65, 0x26];

        [
            &discriminator[..],
            &shares.to_le_bytes(),
            &available.to_le_bytes(),
            &disinvested.to_le_bytes(),
            &from_reserve.to_le_bytes(),
        ]
        .concat()
    }

    fn landing<'l, 'd>(events: &'l [Emitted<'d>]) -> Landing<'l, 'd> {
        Landing { events, balances: &[], logs_truncated: false, shared: false }
    }

    fn u64_value(landed: Landed) -> u64 {
        match landed {
            Landed::Value(scalar) => u64::from_le_bytes(scalar.as_slice().try_into().unwrap()),
            Landed::Absent(absence) => panic!("absent: {absence:?}"),
        }
    }

    /// A withdrawal across two reserves emits one event for each `withdraw`, and the outputs add up
    /// over both, each of the available tokens and the disinvested liquidity.
    #[test]
    fn a_withdrawal_across_two_reserves_sums_its_events() {
        let documents = documents();
        let recipe = documents.recipe();
        let first = withdraw_event(60, 40, 7, 22);
        let second = withdraw_event(40, 0, 9, 41);
        let events = [
            Emitted { program: address(KVAULT), data: &first, from_log: false },
            Emitted { program: address(KVAULT), data: &second, from_log: false },
        ];

        assert_eq!(u64_value(recipe.landed_output(&[], &landing(&events), 0).unwrap()), 100);
        assert_eq!(u64_value(recipe.landed_output(&[], &landing(&events), 1).unwrap()), 40 + 22 + 41);
    }

    #[test]
    fn an_event_of_another_program_does_not_count() {
        let documents = documents();
        let recipe = documents.recipe();
        let data = withdraw_event(60, 40, 7, 22);
        let events = [Emitted { program: address(SHARE_MINT), data: &data, from_log: true }];

        assert_eq!(recipe.landed_output(&[], &landing(&events), 0), Ok(Landed::Absent(Absence::NoEvent)));
    }

    #[test]
    fn a_body_that_does_not_fit_the_layout_fails() {
        let documents = documents();
        let recipe = documents.recipe();
        let data = [withdraw_event(60, 40, 7, 22), vec![0]].concat();
        let short = withdraw_event(60, 40, 7, 22).get(..20).unwrap().to_vec();

        for data in [data, short] {
            let events = [Emitted { program: address(KVAULT), data: &data, from_log: false }];

            assert_eq!(recipe.landed_output(&[], &landing(&events), 0), Err(EngineError::EventLayout));
        }
    }

    #[test]
    fn a_truncated_log_leaves_a_log_event_unknown() {
        let documents = documents();
        let recipe = documents.recipe();
        let data = withdraw_event(60, 40, 7, 22);
        let from_log = [Emitted { program: address(KVAULT), data: &data, from_log: true }];
        let from_cpi = [Emitted { program: address(KVAULT), data: &data, from_log: false }];
        let truncated = |events| Landing { logs_truncated: true, ..landing(events) };

        assert_eq!(recipe.landed_output(&[], &truncated(&from_log), 0), Ok(Landed::Absent(Absence::Truncated)));
        assert_eq!(recipe.landed_output(&[], &truncated(&[]), 0), Ok(Landed::Absent(Absence::Truncated)));
        assert_eq!(u64_value(recipe.landed_output(&[], &truncated(&from_cpi), 0).unwrap()), 60);
    }

    #[test]
    fn a_layout_walk_reads_nested_and_variable_fields() {
        let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
        catalog.compile_interface(WITHDRAW).unwrap();
        let text = KAMINO_WITHDRAW.replace(
            r#"["sharesToBurn", "u64"],"#,
            r#"["memo", "string"], ["legs", { "vec": { "struct": [["reserve", "address"], ["paid", "u64"]] } }], ["fee", { "option": "u64" }], ["sharesToBurn", "u64"],"#,
        );
        let implementation = catalog.compile_implementation(&text).unwrap().bytes.clone();
        let view = Implementation::parse(&implementation).unwrap();
        let body = [
            &[0x14, 0xbf, 0x0f, 0xe7, 0xc4, 0x31, 0x65, 0x26][..],
            &[2, 0, 0, 0, b'h', b'i'],
            &[2, 0, 0, 0],
            &[1; 32],
            &5u64.to_le_bytes(),
            &[2; 32],
            &6u64.to_le_bytes(),
            &[1],
            &3u64.to_le_bytes(),
            &[60, 0, 0, 0, 0, 0, 0, 0],
            &[0; 24],
        ]
        .concat();
        let decoded = decode_event(&view, 0, &body).unwrap().unwrap();

        assert_eq!(decoded.field(b"sharesToBurn").unwrap().bytes, &60u64.to_le_bytes());
        assert_eq!(decode_event(&view, 0, &[0; 8]).map(|decoded| decoded.is_none()), Ok(true));
    }

    #[test]
    fn a_balance_change_reads_the_owners_accounts_of_the_mint() {
        let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
        catalog.compile_interface(WITHDRAW).unwrap();
        let text = KAMINO_WITHDRAW.replace(
            r#""sharesBurned": { "event": "WithdrawResultEvent", "field": "sharesToBurn", "sum": true }"#,
            r#""sharesBurned": { "delta": { "owner": "{inputs.owner}", "mint": "{outputs.shareMint}", "direction": "decrease" } }"#,
        );
        let mut documents = documents();
        documents.implementation = catalog.compile_implementation(&text).unwrap().bytes.clone();
        let recipe = documents.recipe();
        let outputs = address(SHARE_MINT).0;
        let balance = |before, after| TokenBalance { owner: address(FROM), mint: address(SHARE_MINT), before, after };
        let landed = |balances: &[TokenBalance], shared| {
            let landing = Landing { events: &[], balances, logs_truncated: false, shared };

            recipe.landed_output(&outputs, &landing, 0).unwrap()
        };

        assert_eq!(u64_value(landed(&[balance(100, 40), balance(0, 0)], false)), 60);
        assert_eq!(landed(&[balance(40, 100)], false), Landed::Absent(Absence::Opposite));
        assert_eq!(landed(&[], false), Landed::Absent(Absence::NoBalance));
        assert_eq!(landed(&[balance(100, 40)], true), Landed::Absent(Absence::Shared));
    }
}
