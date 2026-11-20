//! An implementation's event layouts and its landed bindings (`DESIGN.md`, 4.1). `events` names
//! each event that a program of the implementation emits, with its borsh layout. `landed` gives each
//! landed output of the interface from an event of the intent's own transaction, or from the change
//! of a token balance in it.

use sdp_intents_spec::wire::{LandedV1, PoolRefV1, ValueRefV1};
use sdp_intents_spec::{AddressSource, BaseType, LandedSource, ValueRef, ValueSource, ValueType};

use super::accounts::Table;
use super::Build;
use crate::diagnostic::{Code, Diagnostic};
use crate::encoding::address;
use crate::envelope::reported;
use crate::event_layout::{discriminator, read_fields, EventLayout};
use crate::reader::{list, Node, Object};
use crate::reference::{parse_value, ValueText};
use crate::scope::Field;

/// An event's `program`, which resolves after the recipe, when the accounts are known.
pub(super) struct PendingProgram {
    text: String,
    pointer: String,
}

/// The keys of a binding that reads an event.
const EVENT_KEYS: [&str; 4] = ["event", "field", "sum", "count"];

impl Build<'_, '_> {
    /// `{ "<Name>": { "program": "…", "fields": [ … ], "discriminator"?: "<hex>" } }`. The
    /// discriminator is Anchor's unless the event states its own.
    pub(super) fn read_events(&mut self, node: &Node<'_>) {
        let Some(mut object) = node.object(self.sink) else { return };
        let names: Vec<String> = node.value.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();

        for name in names {
            let Some(event) = object.field(&name) else { continue };

            if let Some((layout, program)) = self.read_event(&name, &event) {
                self.events.push(layout);
                self.event_programs.push(program);
            }
        }

        object.finish(self.sink);
    }

    fn read_event(&mut self, name: &str, node: &Node<'_>) -> Option<(EventLayout, PendingProgram)> {
        let mut object = node.object(self.sink)?;
        let program = object.required("program", self.sink).and_then(|program| {
            let text = program.str(self.sink)?.to_owned();

            Some(PendingProgram { text, pointer: program.pointer })
        });
        let fields = object.required("fields", self.sink).and_then(|fields| read_fields(&fields, self.sink));
        let stated = object.field("discriminator").and_then(|stated| self.read_event_discriminator(&stated));
        object.finish(self.sink);

        let layout = EventLayout {
            name: name.to_owned(),
            program: ValueRefV1::default(),
            discriminator: stated.unwrap_or_else(|| discriminator(name)),
            fields: fields?,
        };

        Some((layout, program?))
    }

    fn read_event_discriminator(&mut self, node: &Node<'_>) -> Option<[u8; 8]> {
        let text = node.str(self.sink)?;
        match crate::encoding::hex(text).ok().and_then(|bytes| <[u8; 8]>::try_from(bytes).ok()) {
            Some(bytes) => Some(bytes),
            None => {
                self.sink.push(Diagnostic::new(Code::InvalidValue, &node.pointer, "a discriminator is 8 bytes in hex"));
                None
            }
        }
    }

    /// Each event's program: an address, an address input, or an account whose address is static.
    /// The program of an account that the recipe derives is not known until the intent lands.
    pub(super) fn resolve_event_programs(&mut self) {
        let pending = std::mem::take(&mut self.event_programs);

        for (index, program) in pending.iter().enumerate() {
            let value = serde_json::Value::from(program.text.as_str());
            let node = Node { value: &value, pointer: program.pointer.clone() };
            let resolved = self.read_value(&node, self.accounts.len(), Table::Static).and_then(|value| {
                let account = (value.source == ValueSource::Account)
                    .then(|| self.accounts.get(usize::from(value.index)))
                    .flatten()
                    .and_then(|account| account.address().ok());

                match (value.source, account) {
                    (ValueSource::Address | ValueSource::Input, _) => Some(value),
                    (ValueSource::Account, Some(AddressSource::Static { address })) => {
                        Some(ValueRef { source: ValueSource::Address, index: address })
                    }
                    _ => {
                        self.sink.push(
                            Diagnostic::new(
                                Code::InvalidValue,
                                &program.pointer,
                                "an event's program is fixed before the intent lands",
                            )
                            .help("name a program address, an address input, or an account with a static address"),
                        );
                        None
                    }
                }
            });

            if let (Some(resolved), Some(event)) = (resolved, self.events.get_mut(index)) {
                event.program = resolved.into();
            }
        }
    }

    /// `{ "<landed output>": <binding> }`, read after the recipe, so that a balance can name an
    /// output.
    pub(super) fn read_landed(&mut self, node: &Node<'_>) {
        let Some(mut object) = node.object(self.sink) else { return };
        let names: Vec<String> = node.value.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();

        for name in names {
            let Some(binding) = object.field(&name) else { continue };
            let output = self.schema.landed.iter().position(|field| field.name == name);

            let Some((output, field)) =
                output.and_then(|index| Some((u8::try_from(index).ok()?, self.schema.landed.get(index)?)))
            else {
                let known: Vec<&str> = self.schema.landed.iter().map(|field| field.name.as_str()).collect();
                self.sink.push(
                    Diagnostic::new(
                        Code::UnknownReference,
                        &binding.pointer,
                        format!("the interface has no landed output `{name}`"),
                    )
                    .help(match known.is_empty() {
                        true => "the interface states no `landedOutputs`".to_owned(),
                        false => format!("its landed outputs are {}", list(&known)),
                    }),
                );
                continue;
            };

            if let Some(source) = self.read_binding(&binding, field.clone()) {
                self.landed.push(LandedV1::new(output, source));
            }
        }

        object.finish(self.sink);
    }

    fn read_binding(&mut self, node: &Node<'_>, output: Field) -> Option<LandedSource> {
        let mut object = node.object(self.sink)?;
        let source = match object.field("delta") {
            Some(delta) => self.read_delta(&delta, &output),
            None => self.read_event_binding(&mut object, &output),
        };
        object.finish(self.sink);

        source
    }

    /// `{ "event": "<Name>", "field": "<path>" | ["<path>", …], "sum"?: true }` or
    /// `{ "event": "<Name>", "count": true }`. Several paths add up, such as the two parts of a
    /// withdrawal that a vault pays from its available tokens and from a reserve.
    fn read_event_binding(&mut self, object: &mut Object<'_>, output: &Field) -> Option<LandedSource> {
        let pointer = object.pointer().to_owned();
        let event = object.required("event", self.sink).and_then(|event| self.read_event_name(&event));
        let sum = object.field("sum").and_then(|sum| sum.bool(self.sink)).unwrap_or(false);
        let count = object.field("count").and_then(|count| count.bool(self.sink)).unwrap_or(false);
        let field = object.field("field");
        let event = event?;

        if count {
            return match (field, sum) {
                (None, false) => self.check_integer_output(output, &pointer).map(|()| LandedSource::Count { event }),
                _ => {
                    self.sink.push(Diagnostic::new(Code::InvalidValue, &pointer, "a count names no field and no sum"));
                    None
                }
            };
        }

        let Some(field) = field else {
            self.sink.push(
                Diagnostic::new(Code::MissingKey, &pointer, "an event binding names a `field`")
                    .help(format!("the keys are {}", list(&EVENT_KEYS))),
            );
            return None;
        };
        let path = self.read_paths(&field, event, output, sum)?;

        Some(match sum {
            true => LandedSource::Sum { event, path },
            false => LandedSource::Field { event, path },
        })
    }

    pub(super) fn read_event_name(&mut self, node: &Node<'_>) -> Option<u8> {
        let name = node.str(self.sink)?;
        let position = self.events.iter().position(|event| event.name == name);

        match position.and_then(|position| u8::try_from(position).ok()) {
            Some(index) => Some(index),
            None => {
                let known: Vec<&str> = self.events.iter().map(|event| event.name.as_str()).collect();
                self.sink.push(
                    Diagnostic::new(Code::UnknownReference, &node.pointer, format!("no event is named `{name}`")).help(
                        match known.is_empty() {
                            true => "declare the event in the implementation's `events`".to_owned(),
                            false => format!("the events are {}", list(&known)),
                        },
                    ),
                );
                None
            }
        }
    }

    /// One path, or several that add up, joined by `+` in the pool. A path's type must fit the
    /// output, and paths that add up are unsigned integers.
    fn read_paths(&mut self, node: &Node<'_>, event: u8, output: &Field, sum: bool) -> Option<PoolRefV1> {
        let paths: Vec<(String, String)> = match node.value.as_array() {
            Some(_) => node
                .array(self.sink)?
                .iter()
                .map(|path| Some((path.str(self.sink)?.to_owned(), path.pointer.clone())))
                .collect::<Option<_>>()?,
            None => vec![(node.str(self.sink)?.to_owned(), node.pointer.clone())],
        };
        let adds = sum || paths.len() > 1;
        let fits: Vec<Option<()>> =
            paths.iter().map(|(path, pointer)| self.check_path(event, path, pointer, output, adds)).collect();

        if paths.is_empty() {
            self.sink.push(Diagnostic::new(Code::InvalidValue, &node.pointer, "name at least one field"));
        }

        fits.into_iter().collect::<Option<Vec<()>>>()?;
        let joined: Vec<&str> = paths.iter().map(|(path, _)| path.as_str()).collect();

        Some(self.pool.add(joined.join("+").as_bytes()))
    }

    fn check_path(&mut self, event: u8, path: &str, pointer: &str, output: &Field, adds: bool) -> Option<()> {
        let layout = self.events.get(usize::from(event))?;
        let base = match layout.path_type(path) {
            Ok(base) => base,
            Err(reason) => {
                self.sink.push(Diagnostic::new(Code::UnknownReference, pointer, reason));
                return None;
            }
        };
        let wanted = output.shape.value_type;
        let fits = match adds {
            true => base.is_unsigned() && wanted.base.is_unsigned() && !wanted.array,
            false => fits_output(base, wanted),
        };

        if !fits {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                pointer,
                format!(
                    "`{path}` is a `{}`, which does not fit the landed output `{}`, a `{}`{}",
                    crate::value_type::name(base),
                    output.name,
                    crate::value_type::name(wanted.base),
                    if adds { ". Only unsigned integers add up" } else { "" },
                ),
            ));
            return None;
        }

        Some(())
    }

    /// `{ "owner": …, "mint": …, "direction"?: "increase" | "decrease" }`: how much the owner's
    /// balance of the mint grew or shrank in the transaction.
    fn read_delta(&mut self, node: &Node<'_>, output: &Field) -> Option<LandedSource> {
        let mut object = node.object(self.sink)?;
        let owner = object.required("owner", self.sink).and_then(|owner| self.read_balance_value(&owner, false));
        let mint = object.required("mint", self.sink).and_then(|mint| self.read_balance_value(&mint, true));
        let decrease = object.field("direction").and_then(|direction| match direction.str(self.sink)? {
            "increase" => Some(false),
            "decrease" => Some(true),
            other => {
                self.sink.push(
                    Diagnostic::new(Code::InvalidValue, &direction.pointer, format!("`{other}` is not a direction"))
                        .help("the directions are `increase` and `decrease`"),
                );
                None
            }
        });
        let pointer = object.pointer().to_owned();
        object.finish(self.sink);

        self.check_integer_output(output, &pointer)?;
        let (owner, mint) = (owner?, mint?);

        Some(match decrease.unwrap_or(false) {
            true => LandedSource::Decrease { owner, mint },
            false => LandedSource::Increase { owner, mint },
        })
    }

    /// An input, an output, or an address. A balance is read after the intent lands, when only these
    /// are known without the recipe's accounts.
    fn read_balance_value(&mut self, node: &Node<'_>, mint: bool) -> Option<ValueRef> {
        let text = node.str(self.sink)?;
        let reference = matches!(reported(parse_value(text), node, self.sink)?, ValueText::Reference(_));

        if !reference {
            let bytes = reported(address(text), node, self.sink)?;

            return Some(ValueRef { source: ValueSource::Address, index: self.addresses.index(bytes.into()) });
        }

        let value = self.read_value(node, 0, Table::Static)?;
        let base = match value.source {
            ValueSource::Input => self.schema.inputs.get(usize::from(value.index)).map(|field| field.shape.value_type),
            ValueSource::Output => {
                self.schema.outputs.get(usize::from(value.index)).map(|field| field.shape.value_type)
            }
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

        match base {
            Some(ValueType { base: BaseType::Mint, array: false }) => Some(value),
            Some(ValueType { base: BaseType::Address, array: false }) if !mint => Some(value),
            _ => {
                let wanted = if mint { "a mint input or output" } else { "an address input or output" };
                self.sink.push(Diagnostic::new(
                    Code::InvalidValue,
                    &node.pointer,
                    format!("a balance names {wanted}, or an address"),
                ));
                None
            }
        }
    }

    fn check_integer_output(&mut self, output: &Field, pointer: &str) -> Option<()> {
        let wanted = output.shape.value_type;

        if wanted.array || !wanted.base.is_unsigned() {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                pointer,
                format!(
                    "the landed output `{}` is not an unsigned integer, so it cannot hold a count or a balance change",
                    output.name
                ),
            ));
            return None;
        }

        Some(())
    }
}

/// An event field fits a landed output of its type. An address fits an address or a mint.
pub(super) fn fits_output(base: BaseType, wanted: ValueType) -> bool {
    !wanted.array && (base == wanted.base || (base == BaseType::Address && wanted.base == BaseType::Mint))
}

#[cfg(test)]
mod tests {
    use sdp_intents_spec::{Implementation, Interface, LandedSource};

    use crate::diagnostic::Code;
    use crate::test_support::{edit, publishers};
    use crate::Catalog;

    const DEPOSIT: &str = include_str!("../../../../definitions/solana.org/interfaces/vault/deposit.json");
    const KAMINO_DEPOSIT: &str =
        include_str!("../../../../definitions/solana.org/implementations/kamino/vault/deposit.json");
    const REDEEM: &str = include_str!("../../../../definitions/solana.org/interfaces/vault/redeem.json");
    const REQUEST: &str = include_str!("../../../../definitions/solana.org/interfaces/vault/requestWithdrawal.json");
    const CANCEL: &str = include_str!("../../../../definitions/solana.org/interfaces/vault/cancelRequest.json");
    const HASTRA_REQUEST: &str =
        include_str!("../../../../definitions/solana.org/implementations/hastra/wylds/vault/requestWithdrawal.json");
    const HASTRA_CANCEL: &str =
        include_str!("../../../../definitions/solana.org/implementations/hastra/wylds/vault/cancelRequest.json");
    const HASTRA_REDEEM: &str =
        include_str!("../../../../definitions/solana.org/implementations/hastra/wylds/vault/redeem.json");

    fn deposits() -> Catalog {
        let mut catalog = publishers();
        catalog.compile_interface(DEPOSIT).unwrap();

        catalog
    }

    fn redeems() -> Catalog {
        let mut catalog = publishers();
        for text in [REDEEM, REQUEST, CANCEL] {
            catalog.compile_interface(text).unwrap();
        }

        for text in [HASTRA_REQUEST, HASTRA_CANCEL] {
            catalog.compile_implementation(text).unwrap();
        }

        catalog
    }

    fn codes(catalog: &mut Catalog, text: &str) -> Vec<Code> {
        catalog.compile_implementation(text).err().map(|report| report.codes()).unwrap_or_default()
    }

    #[test]
    fn binds_each_landed_output_to_its_event() {
        let mut catalog = deposits();
        let interface_bytes = catalog.compile_interface(DEPOSIT).unwrap().bytes.clone();
        let bytes = catalog.compile_implementation(KAMINO_DEPOSIT).unwrap().bytes.clone();
        let implementation = Implementation::parse(&bytes).unwrap();
        let interface = Interface::parse(&interface_bytes).unwrap();
        let [shares, assets] = implementation.landed().unwrap() else { panic!("two bindings") };

        assert_eq!(interface.landed_outputs().unwrap().len(), 2);
        assert!(matches!(shares.source(), Ok(LandedSource::Field { event: 0, .. })));
        let Ok(LandedSource::Field { path, .. }) = assets.source() else { panic!("a field binding") };
        assert_eq!(implementation.text(path).unwrap(), b"tokenToDeposit+crankFundsToDeposit");
    }

    /// A landed output is known only after the transaction lands, and nothing checks it, so a
    /// postcondition cannot bound it and a plan's message cannot show it.
    #[test]
    fn refuses_a_landed_output_where_the_plan_needs_it() {
        let mut catalog = deposits();
        let in_post_condition = edit(
            KAMINO_DEPOSIT,
            r#""message": "only Kamino vault and ATA instructions run" }"#,
            r#""message": "only Kamino vault and ATA instructions run" },
    { "inflow": { "to": "{inputs.owner}", "mint": "{outputs.shareMint}", "min": "{landed.sharesMinted}" }, "message": "m" }"#,
        );
        let as_output = edit(&in_post_condition, "{landed.sharesMinted}", "{outputs.sharesMinted}");
        let in_message = edit(KAMINO_DEPOSIT, "for at least {inputs.minShares}", "for {landed.sharesMinted}");

        assert_eq!(codes(&mut catalog, &in_post_condition), [Code::ReferenceNotAllowed]);
        assert_eq!(codes(&mut catalog, &as_output), [Code::ReferenceNotAllowed]);
        assert_eq!(codes(&mut catalog, &in_message), [Code::ReferenceNotAllowed]);
    }

    #[test]
    fn refuses_a_binding_that_does_not_fit_its_output() {
        let mut catalog = deposits();
        let signed = edit(KAMINO_DEPOSIT, r#"["sharesToMint", "u64"]"#, r#"["sharesToMint", "i64"]"#);
        let unknown = edit(KAMINO_DEPOSIT, r#""field": "sharesToMint""#, r#""field": "sharesMinted""#);
        let no_event = edit(
            KAMINO_DEPOSIT,
            r#""sharesMinted": { "event": "DepositResultEvent""#,
            r#""sharesMinted": { "event": "Deposit""#,
        );
        let no_output = edit(KAMINO_DEPOSIT, r#""sharesMinted": {"#, r#""shares": {"#);

        assert_eq!(codes(&mut catalog, &signed), [Code::InvalidValue]);
        assert_eq!(codes(&mut catalog, &unknown), [Code::UnknownReference]);
        assert_eq!(codes(&mut catalog, &no_event), [Code::UnknownReference]);
        assert_eq!(codes(&mut catalog, &no_output), [Code::UnknownReference]);
    }

    #[test]
    fn an_implementation_with_events_states_spec_1_3() {
        let mut catalog = deposits();
        let older = edit(KAMINO_DEPOSIT, r#""spec": "sdp-intents@1.3""#, r#""spec": "sdp-intents@1.0""#);

        assert_eq!(codes(&mut catalog, &older), [Code::InvalidValue]);
    }

    #[test]
    fn compiles_a_flow_with_event_outcomes() {
        let mut catalog = redeems();
        let bytes = catalog.compile_implementation(HASTRA_REDEEM).unwrap().bytes.clone();
        let implementation = Implementation::parse(&bytes).unwrap();
        let [fulfilled, cancelled] = implementation.outcomes().unwrap() else { panic!("two outcomes") };
        let message = implementation.condition(fulfilled.condition).unwrap().unwrap().message;

        assert_eq!(implementation.text(fulfilled.name).unwrap(), b"fulfilled");
        assert_eq!(implementation.outcome_outputs(fulfilled).unwrap().len(), 1);
        assert_eq!(implementation.outcome_outputs(cancelled).unwrap().len(), 0);
        assert_eq!(implementation.text(message).unwrap(), b"Hastra paid {l0} of {i2} to {i0}");
    }

    #[test]
    fn an_event_condition_filters_an_address_and_names_only_its_events_fields() {
        let mut catalog = redeems();
        let no_address = edit(
            HASTRA_REDEEM,
            r#""where": { "user": "{inputs.owner}", "vault": "{inputs.asset}" } },
        "message": "Hastra"#,
            r#""where": { "amount": "{inputs.amount}" } },
        "message": "Hastra"#,
        );
        let other_field = edit(HASTRA_REDEEM, "{event.amount} of wYLDS", "{event.admin.key} of wYLDS");
        let unbound = edit(HASTRA_REDEEM, r#""outputs": { "assetsPaid": "{event.amount}" }"#, r#""outputs": {}"#);
        let first_step = edit(
            HASTRA_REDEEM,
            r#""inputs": { "owner": "{inputs.owner}", "vault": "{inputs.vault}" }
        }"#,
            r#""inputs": { "owner": "{inputs.owner}", "vault": "{inputs.vault}" }
        },
        "ready": { "event": { "name": "RedeemCompleted", "where": { "user": "{inputs.owner}" } } }"#,
        );

        assert_eq!(codes(&mut catalog, &no_address), [Code::MissingKey]);
        assert_eq!(codes(&mut catalog, &other_field), [Code::UnknownReference]);
        assert_eq!(codes(&mut catalog, &unbound), [Code::ReferenceNotAllowed]);
        assert_eq!(codes(&mut catalog, &first_step), [Code::InvalidValue]);
    }
}
