//! The recipe: a static list of instructions, a builder call, a remote endpoint, a shielded spend, or a
//! flow of steps.

use sdp_intents_spec::wire::{
    AccountV1, DocumentRefV1, InstructionV1, OutputBindingV1, RangeV1, SegmentV1, ShieldedDocV1,
};
use sdp_intents_spec::{AddressSource, BaseType, RecipeKind, ShieldedProtocol, ValueType};

use super::accounts::Table;
use super::Build;
use crate::circuit::PROTOCOLS;
use crate::diagnostic::{Code, Diagnostic};
use crate::encoding::Shape;
use crate::reader::{list, Node, Object};
use crate::suggest::closest;

const KINDS: [&str; 6] = ["static", "program", "remote", "shielded", "flow", "read"];

pub(super) struct Recipe {
    pub(super) kind: RecipeKind,
    pub(super) url: Vec<u8>,
    /// Set for a shielded recipe.
    pub(super) shielded: Option<ShieldedDocV1>,
    /// A program recipe's `stableBuild`: its builder reads only state that the signer controls.
    pub(super) stable_build: bool,
}

impl Build<'_, '_> {
    pub(super) fn read_recipe(&mut self, node: &Node<'_>) -> Option<Recipe> {
        let mut object = node.object(self.sink)?;
        let kind_node = object.required("kind", self.sink)?;
        let kind = kind_node.str(self.sink)?;

        let recipe = match kind {
            "static" => self.read_static(&mut object),
            "program" => self.read_program(&mut object),
            "remote" => self.read_remote(&mut object),
            "shielded" => self.read_shielded(&mut object),
            "flow" => self.read_flow(&mut object),
            "read" => self.read_static_read(&mut object),
            _ => {
                let diagnostic =
                    Diagnostic::new(Code::InvalidValue, &kind_node.pointer, format!("`{kind}` is not a recipe kind"));

                self.sink.push(match closest(kind, KINDS.into_iter()) {
                    Some(known) => diagnostic.help(format!("did you mean `{known}`?")),
                    None => diagnostic.help(format!("the kinds are {}", list(&KINDS))),
                });
                None
            }
        };
        object.finish(self.sink);

        recipe
    }

    fn read_static(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        if let Some(accounts) = object.required("accounts", self.sink) {
            self.read_accounts(&accounts, Table::Static);
        }

        let instructions =
            object.required("instructions", self.sink).and_then(|instructions| instructions.array(self.sink));
        instructions?.iter().for_each(|instruction| self.read_instruction(instruction));

        if let Some(outputs) = object.field("outputs") {
            self.read_output_bindings(&outputs);
        }

        Some(Recipe { kind: RecipeKind::Static, url: Vec::new(), shielded: None, stable_build: false })
    }

    /// `{ "url": "…", "returns": "instructions" | "transaction" | "outputs", "accounts": { … }, "outputs": { … } }`.
    /// The accounts and the output bindings are optional. They pin what the endpoint must not choose,
    /// such as the share mint or a provider's receiving wallet. An endpoint that returns `outputs`
    /// answers a read interface.
    fn read_remote(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        let url =
            object.required("url", self.sink).and_then(|url| url.str(self.sink).map(|url| url.as_bytes().to_vec()));
        let returns = object.required("returns", self.sink).and_then(|returns| match returns.str(self.sink)? {
            "instructions" => Some(RecipeKind::Remote),
            "transaction" => Some(RecipeKind::RemoteTransaction),
            "outputs" => Some(RecipeKind::RemoteOutputs),
            other => {
                self.sink.push(
                    Diagnostic::new(
                        Code::InvalidValue,
                        &returns.pointer,
                        format!("`{other}` is not what an endpoint returns"),
                    )
                    .help("an endpoint returns `instructions`, `transaction`, or `outputs`"),
                );
                None
            }
        });

        if let Some(accounts) = object.field("accounts") {
            self.read_accounts(&accounts, Table::Static);
        }

        if let Some(outputs) = object.field("outputs") {
            self.read_output_bindings(&outputs);
        }

        Some(Recipe { kind: returns?, url: url?, shielded: None, stable_build: false })
    }

    /// `{ "protocol", "pool", "circuit", "accounts", "notes", "deposits", "withdrawals" }`. The first
    /// account is the spender, whose notes the spend consumes. Each entry is stored as an instruction
    /// of the pool, notes first, so the account sources and segments of a static recipe apply to it.
    fn read_shielded(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        let protocol = object.required("protocol", self.sink).and_then(|protocol| self.read_protocol(&protocol));
        let pool = object.required("pool", self.sink).and_then(|pool| self.read_literal_address(&pool));
        let circuit = object.required("circuit", self.sink);

        if let Some(accounts) = object.required("accounts", self.sink) {
            self.read_accounts(&accounts, Table::Static);
        }

        if self.account_names.first().map(String::as_str) != Some("spender") {
            self.sink.push(
                Diagnostic::new(
                    Code::MissingKey,
                    &format!("{}/accounts/0", object.pointer()),
                    "the first account is not `spender`",
                )
                .help("name the account whose notes the spend consumes `spender`, and list it first"),
            );
        }

        let pool = self.program_account(pool?, "pool")?;
        let entries = [ShieldedList::NOTES, ShieldedList::DEPOSITS, ShieldedList::WITHDRAWALS]
            .map(|list| self.read_shielded_list(object, list, pool));

        if entries.iter().all(|count| *count == 0) {
            self.sink.push(
                Diagnostic::new(Code::MissingKey, object.pointer(), "the spend creates no note and moves nothing")
                    .help("list at least one of `notes`, `deposits`, and `withdrawals`"),
            );
        }

        let protocol = protocol?;
        let circuit = circuit.and_then(|circuit| self.read_circuit(&circuit, protocol));
        let [_, deposits, withdrawals] = entries;
        let doc = ShieldedDocV1 {
            protocol: protocol.into(),
            deposits: self.fit(deposits, "deposits")?,
            withdrawals: self.fit(withdrawals, "withdrawals")?,
            circuit: circuit?,
        };

        Some(Recipe { kind: RecipeKind::Shielded, url: Vec::new(), shielded: Some(doc), stable_build: false })
    }

    /// The entries of one list, each stored as an instruction of the pool. Returns how many it read.
    fn read_shielded_list(&mut self, object: &mut Object<'_>, list: ShieldedList, pool: u8) -> usize {
        let entries = object.field(list.key).and_then(|entries| entries.array(self.sink)).unwrap_or_default();
        entries.iter().for_each(|entry| self.read_shielded_entry(entry, list, pool));

        entries.len()
    }

    /// `solana.org/privacyRings.confidential@1.0.0`: a circuit of the recipe's protocol, at its exact
    /// version.
    fn read_circuit(&mut self, node: &Node<'_>, protocol: ShieldedProtocol) -> Option<DocumentRefV1> {
        let pinned = node.str(self.sink)?;
        let range = crate::id::IdRange::parse(pinned).ok();
        let Some(circuit) = range.as_ref().and_then(|range| self.catalog.circuit(range)) else {
            self.sink.push(
                Diagnostic::new(Code::UnknownReference, &node.pointer, format!("no circuit `{pinned}` is defined"))
                    .help(format!(
                        "name a circuit at its exact version. The defined circuits are {}",
                        list(&self.catalog.circuit_ids())
                    )),
            );

            return None;
        };

        if circuit.protocol != protocol {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!("`{pinned}` is a circuit of another protocol than the recipe's"),
            ));

            return None;
        }

        Some(DocumentRefV1 { id: circuit.document_id, name: self.pool.add(circuit.id.name.as_bytes()) })
    }

    fn read_protocol(&mut self, node: &Node<'_>) -> Option<ShieldedProtocol> {
        let name = node.str(self.sink)?;
        let found = PROTOCOLS.iter().find(|(known, _)| *known == name).map(|(_, protocol)| *protocol);

        if found.is_none() {
            let names: Vec<&str> = PROTOCOLS.iter().map(|(known, _)| *known).collect();
            self.sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, format!("`{name}` is not a shielded protocol"))
                    .help(format!("the protocols are {}", list(&names))),
            );
        }

        found
    }

    /// `{ "owner": "recipient", "asset": { … }, "amount": { … }, "data": [ … ] }` for a note, and the
    /// same with `from` or `to` and no data for a deposit or a withdrawal. The asset is an `address`
    /// segment and the amount a `u64le` segment.
    fn read_shielded_entry(&mut self, node: &Node<'_>, list: ShieldedList, pool: u8) {
        let Some(mut object) = node.object(self.sink) else {
            return;
        };
        let pointer = object.pointer().to_owned();
        let account = object.required(list.account, self.sink).and_then(|account| self.account_by_name(&account));
        let asset = object.required("asset", self.sink);
        let amount = object.required("amount", self.sink);
        let data = match list.has_data {
            true => object.field("data").and_then(|data| data.array(self.sink)).unwrap_or_default(),
            false => Vec::new(),
        };
        object.finish(self.sink);

        if list.key == ShieldedList::DEPOSITS.key && account.is_some_and(|account| account != 0) {
            self.sink.push(
                Diagnostic::new(
                    Code::InvalidValue,
                    &format!("{pointer}/from"),
                    "a deposit comes from another account than the spender",
                )
                .help("the spender signs the spend, so a deposit comes `from` the `spender`"),
            );
        }

        let visible = self.accounts.len();
        let nodes: Vec<Option<Node<'_>>> = [asset, amount].into_iter().chain(data.into_iter().map(Some)).collect();
        let segments: Option<Vec<SegmentV1>> = nodes
            .iter()
            .map(|segment| segment.as_ref().and_then(|segment| self.read_segment(segment, visible, false)))
            .collect();

        let (Some(account), Some(segments)) = (account, segments) else {
            return;
        };

        let first_account = self.instruction_accounts.len();
        self.instruction_accounts.push(account);

        let accounts = self.range(first_account, self.instruction_accounts.len(), "instruction accounts");

        if let (Some(accounts), Some(segments)) = (accounts, self.push_segments(segments)) {
            self.instructions.push(InstructionV1 { program: pool, accounts, segments });
        }
    }

    /// The builder call is one instruction, which passes every implementation account, in order, to the
    /// builder program. An output binding pins an output that the builder returns, so the service
    /// knows its address before the build, such as the share mint whose decimals an amount takes.
    fn read_program(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        let program = object.required("program", self.sink).and_then(|program| self.read_literal_address(&program));

        if let Some(accounts) = object.required("accounts", self.sink) {
            self.read_accounts(&accounts, Table::Builder);
        }

        if let Some(outputs) = object.field("outputs") {
            self.read_output_bindings(&outputs);
        }

        let account_count = self.accounts.len();
        let data = object.required("data", self.sink).and_then(|data| data.array(self.sink));
        let segments: Vec<SegmentV1> =
            data?.iter().filter_map(|segment| self.read_segment(segment, account_count, true)).collect();

        let first_account = self.instruction_accounts.len();
        let indexes: Vec<u8> = (0..account_count).map(|index| self.fit(index, "accounts")).collect::<Option<_>>()?;
        self.instruction_accounts.extend(indexes);

        let program = self.program_account(program?, "program")?;
        let instruction = InstructionV1 {
            program,
            accounts: self.range(first_account, self.instruction_accounts.len(), "instruction accounts")?,
            segments: self.push_segments(segments)?,
        };
        self.instructions.push(instruction);

        let stable_build = object.field("stableBuild").map_or(Some(false), |stable| stable.bool(self.sink))?;

        Some(Recipe { kind: RecipeKind::Program, url: Vec::new(), shielded: None, stable_build })
    }

    /// `{ "program": "…", "accounts": ["source", …], "data": [ … ] }`.
    fn read_instruction(&mut self, node: &Node<'_>) {
        let Some(mut object) = node.object(self.sink) else {
            return;
        };
        let program = object.required("program", self.sink).and_then(|program| {
            let text = program.str(self.sink)?.to_owned();

            self.read_literal_address(&program).and_then(|address| self.program_account(address, &text))
        });
        let accounts = object.required("accounts", self.sink).and_then(|accounts| accounts.array(self.sink));
        let data = object.required("data", self.sink).and_then(|data| data.array(self.sink));
        object.finish(self.sink);

        let indexes: Vec<Option<u8>> =
            accounts.unwrap_or_default().iter().map(|account| self.account_by_name(account)).collect();
        let all_accounts = self.accounts.len();
        let segments: Vec<SegmentV1> = data
            .unwrap_or_default()
            .iter()
            .filter_map(|segment| self.read_segment(segment, all_accounts, false))
            .collect();

        let (Some(program), Some(indexes)) = (program, indexes.into_iter().collect::<Option<Vec<u8>>>()) else {
            return;
        };

        let first_account = self.instruction_accounts.len();
        self.instruction_accounts.extend(indexes);
        let accounts = self.range(first_account, self.instruction_accounts.len(), "instruction accounts");

        if let (Some(accounts), Some(segments)) = (accounts, self.push_segments(segments)) {
            self.instructions.push(InstructionV1 { program, accounts, segments });
        }
    }

    fn account_by_name(&mut self, node: &Node<'_>) -> Option<u8> {
        let name = node.str(self.sink)?;
        let index = self.account_names.iter().position(|known| known == name);

        if index.is_none() {
            let diagnostic =
                Diagnostic::new(Code::UnknownReference, &node.pointer, format!("no account is named `{name}`"));
            let help = match closest(name, self.account_names.iter().map(String::as_str)) {
                Some(known) => format!("did you mean `{known}`?"),
                None => format!("the accounts are {}", list(&self.account_names)),
            };

            self.sink.push(diagnostic.help(help));
        }

        self.fit(index?, "accounts")
    }

    /// The account of a program. A static account with the same address is used when there is one.
    fn program_account(&mut self, address: u8, name: &str) -> Option<u8> {
        let existing =
            self.accounts.iter().position(|account| account.address() == Ok(AddressSource::Static { address }));

        let index = existing.unwrap_or_else(|| {
            let account =
                AccountV1::new(self.pool.add(name.as_bytes()), false, false, AddressSource::Static { address });
            self.push_account(name.to_owned(), account);

            self.accounts.len().saturating_sub(1)
        });

        self.fit(index, "accounts")
    }

    fn push_segments(&mut self, segments: Vec<SegmentV1>) -> Option<RangeV1> {
        let first = self.segments.len();
        self.segments.extend(segments);

        self.range(first, self.segments.len(), "segments")
    }

    /// `{ "shareMint": "shareMint" }`: each output comes from an account of the table.
    fn read_output_bindings(&mut self, node: &Node<'_>) {
        let Some(map) = node.value.as_object() else {
            self.sink.push(Diagnostic::new(
                Code::WrongType,
                &node.pointer,
                "expected an object of output names to account names",
            ));
            return;
        };

        let bindings: Vec<OutputBindingV1> = map
            .iter()
            .filter_map(|(output, account)| {
                let pointer = format!("{}/{}", node.pointer, crate::spans::escape_pointer(output));
                let output_index = self.schema.outputs.iter().position(|field| field.name == *output);
                let one_address = output_index
                    .and_then(|index| self.schema.outputs.get(index))
                    .is_none_or(|field| is_one_address(field.shape));
                let account_index =
                    account.as_str().and_then(|name| self.account_names.iter().position(|known| known == name));

                if output_index.is_none() {
                    self.sink.push(
                        Diagnostic::new(
                            Code::UnknownReference,
                            &pointer,
                            format!("the interface has no output `{output}`"),
                        )
                        .at_key(),
                    );
                }

                if account_index.is_none() {
                    self.sink.push(Diagnostic::new(
                        Code::UnknownReference,
                        &pointer,
                        "this names no account of the table",
                    ));
                }

                if !one_address {
                    self.sink.push(Diagnostic::new(
                        Code::WrongType,
                        &pointer,
                        format!("output `{output}` is not one address, so no account binds it"),
                    ));
                }

                Some(OutputBindingV1 {
                    output: crate::limits::fit_u8(output_index?, &pointer, "outputs", self.sink)?,
                    account: crate::limits::fit_u8(account_index?, &pointer, "accounts", self.sink)?,
                })
            })
            .collect();

        self.output_bindings.extend(bindings);
    }
}

fn is_one_address(shape: Shape) -> bool {
    let ValueType { base, array } = shape.value_type;

    !array && !shape.optional && matches!(base, BaseType::Address | BaseType::Mint)
}

/// One list of a shielded recipe: its key, the key of its account, and whether its entries carry data.
#[derive(Clone, Copy)]
struct ShieldedList {
    key: &'static str,
    account: &'static str,
    has_data: bool,
}

impl ShieldedList {
    const NOTES: Self = Self { key: "notes", account: "owner", has_data: true };
    const DEPOSITS: Self = Self { key: "deposits", account: "from", has_data: false };
    const WITHDRAWALS: Self = Self { key: "withdrawals", account: "to", has_data: false };
}

#[cfg(test)]
mod tests {
    use crate::diagnostic::Code;
    use crate::test_support::{edit, publishers};

    const DEPOSIT: &str = include_str!("../../../../definitions/solana.org/interfaces/vault/deposit.json");
    const KAMINO_DEPOSIT: &str =
        include_str!("../../../../definitions/solana.org/implementations/kamino/vault/deposit.json");

    #[test]
    fn a_builder_binds_only_an_output_that_is_one_address() {
        let mut catalog = publishers();
        let interface = edit(
            DEPOSIT,
            r#"{ "name": "shareMint", "type": "mint" }"#,
            r#"{ "name": "shareMint", "type": "mint" }, { "name": "fee", "type": "u64" }"#,
        );
        catalog.compile_interface(&interface).unwrap();

        let binds_fee =
            edit(KAMINO_DEPOSIT, r#""shareMint": "shareMint" }"#, r#""shareMint": "shareMint", "fee": "vault" }"#);
        let report = catalog.compile_implementation(&binds_fee).unwrap_err();

        assert_eq!(report.diagnostics.len(), 1);
        assert_eq!(report.diagnostics[0].code, Code::WrongType);
        assert_eq!(report.diagnostics[0].pointer, "/recipe/outputs/fee");
    }
}
