//! The names table: addresses that the implementation derives, each with a label that a message prints
//! in place of the address (`DESIGN.md`, 4.5). A name is `{ "address": <address>, "label": <template> }`.
//! The address is a value or a program address, as an account's is, and the label names only inputs.

use sdp_intents_spec::wire::NameV1;
use sdp_intents_spec::AddressSource;

use super::accounts::Table;
use super::Build;
use crate::diagnostic::{Code, Diagnostic};
use crate::reader::Node;
use crate::scope::{Allowed, Names};
use crate::template::compile_template;

impl Build<'_, '_> {
    /// Reads the names after the recipe, so that a name can name any account.
    pub(super) fn read_names(&mut self, node: &Node<'_>) {
        let Some(nodes) = node.array(self.sink) else {
            return;
        };

        nodes.iter().for_each(|name| self.read_name(name));
    }

    fn read_name(&mut self, node: &Node<'_>) {
        let Some(mut object) = node.object(self.sink) else {
            return;
        };

        let address_node = object.required("address", self.sink);
        let address = address_node.as_ref().and_then(|address| self.read_address(address, Table::Static));
        let label = object.required("label", self.sink).and_then(|label| {
            let names = Names::new(self.schema, &[], Allowed { payers: false, accounts: false, builder: false });

            compile_template(&label, &names, self.sink)
        });
        object.finish(self.sink);

        match (address, address_node) {
            (Some(address @ (AddressSource::Value(_) | AddressSource::Pda { .. })), _) => {
                if let Some(label) = label {
                    let label = self.pool.add(&label);
                    self.names.push(NameV1::new(label, address));
                }
            }
            (Some(_), Some(node)) => self.sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, "a name's address is derived")
                    .help("name an account, such as `{accounts.vault}`, or a `pda`"),
            ),
            _ => {}
        }
    }
}
