use sdp_intents_spec::wire::{
    DocumentKind, InputKindV1, InterfaceDocV1, InterfaceExtensionV1, InterfaceLandedV1, InterfaceSuggestionsV1,
    LandedOutputV1, LiteralV1, OutputV1, ValueRefV1,
};

use sdp_intents_spec::{Address, Interface};

use crate::diagnostic::{Code, Diagnostic};
use crate::envelope::Envelope;
use crate::limits;
use crate::writer::Writer;

use super::{Build, Document, SuggestionTables};
impl Build {
    pub(super) fn write(&mut self, envelope: &Envelope, document: Document<'_>) -> Option<Vec<u8>> {
        let name = self.pool.add(envelope.id.name.as_bytes());
        let display = self.pool.add(document.display);
        let outputs: Vec<OutputV1> = document
            .outputs
            .iter()
            .map(|output| OutputV1 {
                name: self.pool.add(output.name.as_bytes()),
                value_type: output.shape.value_type.into(),
            })
            .collect();
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        let landed: Vec<LandedOutputV1> = document
            .landed
            .iter()
            .zip(document.landed_mints)
            .map(|(output, mint)| LandedOutputV1 {
                name: self.pool.add(output.name.as_bytes()),
                value_type: output.shape.value_type.into(),
                amount_mint: *mint,
            })
            .collect();
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        let SuggestionTables { kinds, suggestions } = self.suggestion_tables(&document);

        let mut writer = Writer::new::<InterfaceDocV1>();
        let displays_outputs =
            !landed.is_empty() || document.output_mints.iter().any(|mint| *mint != ValueRefV1::default());
        let fixed = InterfaceDocV1 {
            id: envelope.document_id,
            name,
            display,
            inputs: writer.table(document.inputs),
            outputs: writer.table(&outputs),
            post_conditions: writer.table(document.post_conditions),
            addresses: writer.addresses(&self.addresses),
            literals: writer.table::<LiteralV1>(&[]),
            pool: writer.pool(&self.pool),
            flags: document.flags,
            ..InterfaceDocV1::default()
        };

        let suggests = document.suggestions.is_some() || !document.input_kinds.is_empty();

        if displays_outputs || suggests {
            let extension = InterfaceExtensionV1 { output_amount_mints: writer.table(document.output_mints) };
            writer.extension(&extension);
        }

        if !landed.is_empty() || suggests {
            let extension = InterfaceLandedV1 { landed_outputs: writer.table(&landed) };
            writer.landed(&extension);
        }

        if suggests {
            let fixed = InterfaceSuggestionsV1 { input_kinds: writer.table(&kinds), ..suggestions };
            writer.suggestions(&fixed);
        }

        let header = writer.header(DocumentKind::Interface);
        let bytes = limits::written(writer.finish(&InterfaceDocV1 { header, ..fixed }), &mut self.sink)?;
        limits::check(&mut self.sink, "", "bytes in the document", bytes.len(), limits::DOCUMENT_BYTES);

        match Interface::parse(&bytes) {
            Ok(interface) => limits::check_spec(sdp_intents_spec::limits::check_interface(&interface), &mut self.sink),
            Err(error) => self.sink.push(Diagnostic::new(
                Code::Internal,
                "",
                format!("the compiled interface does not parse: {error}"),
            )),
        }

        self.sink.is_empty().then_some(bytes)
    }

    pub(super) fn suggestion_tables(&mut self, document: &Document<'_>) -> SuggestionTables {
        // The pool is laid out once, so the suggestions' texts join it before the writer starts.
        let kinds: Vec<InputKindV1> = document
            .input_kinds
            .iter()
            .map(|(input, kind)| InputKindV1 { input: *input, kind: self.pool.add(kind.as_bytes()) })
            .collect();
        let suggestions = match document.suggestions {
            Some(suggestion) => InterfaceSuggestionsV1 {
                owner: Address(suggestion.owner),
                name: self.pool.add(suggestion.name.as_bytes()),
                ..InterfaceSuggestionsV1::default()
            },
            None => InterfaceSuggestionsV1::default(),
        };
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        SuggestionTables { kinds, suggestions }
    }
}
