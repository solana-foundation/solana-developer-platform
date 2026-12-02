//! A static read (`DESIGN.md`, 4.20): each output of a read interface is bytes of an account.

use sdp_intents_spec::wire::{PodU32, ReadOutputV1};
use sdp_intents_spec::RecipeKind;

use super::accounts::{read_integer, Table};
use super::recipe::Recipe;
use super::Build;
use crate::diagnostic::{Code, Diagnostic};
use crate::reader::{Node, Object};

impl Build<'_, '_> {
    /// `{ "accounts": [ … ], "outputs": { "amount": { "account": "{accounts.tokenAccount}", "owner": "…",
    /// "offset": "64", "absent": "0" } } }`. The output's type gives the length of the bytes.
    pub(super) fn read_static_read(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        if let Some(accounts) = object.required("accounts", self.sink) {
            self.read_accounts(&accounts, Table::Static);
        }

        let mut outputs = object.required("outputs", self.sink)?.object(self.sink)?;
        let schema = self.schema;
        let read: Vec<Option<ReadOutputV1>> = schema
            .outputs
            .iter()
            .map(|output| {
                let node = outputs.required(&output.name, self.sink)?;

                self.read_output_entry(&node, output.shape.value_type)
            })
            .collect();
        outputs.finish(self.sink);

        self.read_outputs = read.into_iter().collect::<Option<Vec<_>>>()?;

        Some(Recipe { kind: RecipeKind::Read, url: Vec::new(), shielded: None, stable_build: false })
    }

    fn read_output_entry(&mut self, node: &Node<'_>, value_type: sdp_intents_spec::ValueType) -> Option<ReadOutputV1> {
        let mut object = node.object(self.sink)?;
        let visible = self.accounts.len();
        let account =
            object.required("account", self.sink).and_then(|account| self.read_account_index(&account, visible));
        let owner = object.required("owner", self.sink).and_then(|owner| self.read_literal_address(&owner));
        let offset = object.required("offset", self.sink).and_then(|offset| read_integer::<u32>(&offset, self.sink));
        let absent = object.field("absent");
        object.finish(self.sink);

        if value_type.fixed_len().is_none() {
            self.sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, "a static read reads only a value of a fixed size")
                    .help("read an integer, a bool, an address, or a mint, or read with a builder program"),
            );
            return None;
        }

        let absent = match absent {
            Some(absent) => crate::borsh::encode(&absent, value_type, self.sink)?,
            None => Vec::new(),
        };

        Some(ReadOutputV1 {
            account: account?,
            owner: owner?,
            offset: PodU32::new(offset?),
            absent: self.pool.add(&absent),
        })
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_spec::{Implementation, Interface, RecipeKind, ValueRef, ValueSource};

    use crate::diagnostic::Code;
    use crate::test_support::{edit, publishers, TOKEN_TRANSFER};

    const TOKEN_BALANCE: &str = include_str!("../../../../definitions/solana.org/interfaces/token/balance.json");
    const SPL_TOKEN_BALANCE: &str =
        include_str!("../../../../definitions/solana.org/implementations/splToken/balance.json");

    #[test]
    fn compiles_a_static_read_with_its_absent_value() {
        let mut catalog = publishers();
        let interface = catalog.compile_interface(TOKEN_BALANCE).unwrap().bytes.clone();
        let compiled = catalog.compile_implementation(SPL_TOKEN_BALANCE).unwrap();
        let implementation = Implementation::parse(&compiled.bytes).unwrap();
        let [read] = implementation.read_outputs().unwrap() else { panic!("the read has one output") };
        let interface = Interface::parse(&interface).unwrap();

        assert!(interface.is_read());
        assert_eq!(interface.output_amount_mint(0), Ok(ValueRef { source: ValueSource::Input, index: 1 }));
        assert_eq!(implementation.recipe(), Ok(RecipeKind::Read));
        assert_eq!(read.offset.get(), 64);
        assert_eq!(implementation.text(read.absent).unwrap(), 0u64.to_le_bytes());
    }

    #[test]
    fn a_read_interface_refuses_a_postcondition_and_a_signer() {
        let text = edit(TOKEN_BALANCE, r#""type": "address" }"#, r#""type": "address", "signer": true }"#);
        let text = edit(
            &text,
            r#""postConditions": []"#,
            r#""postConditions": [{ "noOtherOutflows": { "from": "{inputs.owner}" }, "message": "m" }]"#,
        );
        let report = publishers().compile_interface(&text).map(|_| ()).unwrap_err();

        assert_eq!(report.codes(), [Code::InvalidValue, Code::InvalidValue]);
    }

    #[test]
    fn only_a_read_interface_takes_a_read_recipe() {
        let mut catalog = publishers();
        catalog.compile_interface(TOKEN_TRANSFER).unwrap();
        let text = edit(SPL_TOKEN_BALANCE, "solana.org/token.balance@^1", "solana.org/token.transfer@^1");
        let report = catalog.compile_implementation(&text).map(|_| ()).unwrap_err();

        assert!(report.codes().contains(&Code::InvalidValue));
    }
}
