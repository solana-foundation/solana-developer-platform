use sha2::{Digest as _, Sha256};

use sdp_intents_compiler::{CompiledCircuit, CompiledImplementation, CompiledInterface};
use sdp_intents_registry_client::{
    self as registry, IndexAuthorities, NewCircuit, NewImplementation, NewInterface, Publication,
    VERSION_DOCUMENT_OFFSET,
};

use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::Address;

use super::{implemented_index, place, step, Document, Side, Step, StepSigner, StepTransaction, Sync};
const BUFFER_PART: usize = 800;
impl Sync<'_> {
    pub(super) fn interface_steps(&self, interface: &CompiledInterface) -> Result<Vec<Step>, String> {
        let at = place(DocumentKind::Interface, &interface.id, &interface.version)?;
        let index = (!self.exists(&at.index)).then(|| {
            let new = NewInterface {
                payer: &self.authority,
                authority: &self.authority,
                organization: &at.organization,
                index: &at.index,
            };

            let instruction = registry::create_interface(&new, &interface.id.name_hash(), IndexAuthorities::default());

            step(format!("create the interface index {}", interface.id), vec![instruction])
        });
        let document = Document {
            id: &interface.id,
            version: &interface.version,
            bytes: &interface.bytes,
            at,
            interface_index: None,
            kind: DocumentKind::Interface,
        };

        Ok(index.into_iter().chain(self.publish_step(&document)?).collect())
    }

    pub(super) fn circuit_steps(&self, circuit: &CompiledCircuit) -> Result<Vec<Step>, String> {
        let at = place(DocumentKind::Circuit, &circuit.id, &circuit.version)?;
        let index = (!self.exists(&at.index)).then(|| {
            let new = NewCircuit {
                payer: &self.authority,
                authority: &self.authority,
                organization: &at.organization,
                index: &at.index,
            };

            let instruction = registry::create_circuit(&new, &circuit.id.name_hash(), &Address::default());

            step(format!("create the circuit index {}", circuit.id), vec![instruction])
        });
        let document = Document {
            id: &circuit.id,
            version: &circuit.version,
            bytes: &circuit.bytes,
            at,
            interface_index: None,
            kind: DocumentKind::Circuit,
        };

        Ok(index.into_iter().chain(self.publish_step(&document)?).collect())
    }

    pub(super) fn implementation_index_step(
        &self,
        implementation: &CompiledImplementation,
    ) -> Result<Option<Step>, String> {
        let at = place(DocumentKind::Implementation, &implementation.id, &implementation.version)?;

        if self.exists(&at.index) {
            return Ok(None);
        }

        let interface_index = implemented_index(implementation)?;
        let new = NewImplementation {
            payer: &self.authority,
            authority: &self.authority,
            organization: &at.organization,
            interface_index: &interface_index,
            index: &at.index,
        };

        let instruction = registry::create_implementation(&new, &implementation.id.name_hash(), &Address::default());

        Ok(Some(step(format!("create the implementation index {}", implementation.id), vec![instruction])))
    }

    pub(super) fn implementation_version_step(
        &self,
        implementation: &CompiledImplementation,
    ) -> Result<Option<Step>, String> {
        let document = Document {
            id: &implementation.id,
            version: &implementation.version,
            bytes: &implementation.bytes,
            at: place(DocumentKind::Implementation, &implementation.id, &implementation.version)?,
            interface_index: Some(implemented_index(implementation)?),
            kind: DocumentKind::Implementation,
        };

        self.publish_step(&document)
    }

    /// Writes the document to a buffer in parts, then publishes it. A version that the registry
    /// holds must hold the same document, because a version never changes.
    pub(super) fn publish_step(&self, document: &Document<'_>) -> Result<Option<Step>, String> {
        let label = format!("{}@{}", document.id, *document.version);
        let at = &document.at;

        if let Some(account) = self.accounts.get(&at.version) {
            return match account.data.get(VERSION_DOCUMENT_OFFSET..) == Some(document.bytes) {
                true => Ok(None),
                false => Err(format!("the registry holds another document at {label}. Publish a new version.")),
            };
        }

        let bytes = document.bytes;
        let document_hash: [u8; 32] = Sha256::digest(bytes).into();
        let buffer_id = document_hash.first_chunk::<4>().map_or(0, |prefix| u32::from_le_bytes(*prefix));
        let buffer = registry::buffer_address(&self.writer, buffer_id).map_err(|error| error.to_string())?;
        let writes = bytes
            .chunks(BUFFER_PART)
            .zip((0..).step_by(BUFFER_PART))
            .map(|(part, offset)| {
                registry::write_buffer(&self.writer, &buffer, buffer_id, bytes.len(), offset, part)
                    .map(|instruction| StepTransaction { signer: StepSigner::Writer, instructions: vec![instruction] })
                    .map_err(|error| error.to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;

        let publication = Publication {
            payer: self.authority,
            authority: self.authority,
            organization: at.organization,
            index: at.index,
            buffer,
            buffer_writer: self.writer,
            version: at.version,
            interface_index: document.interface_index,
            lower_version: self.neighbour(document, Side::Lower)?,
            higher_version: self.neighbour(document, Side::Higher)?,
        };

        let publish = StepTransaction {
            signer: StepSigner::Authority,
            instructions: vec![publication.instruction(&document_hash)],
        };

        let transactions = writes.into_iter().chain([publish]).collect();

        Ok(Some(Step { description: format!("publish {label}"), transactions }))
    }

    /// The version account of the live version beside an interface's new version in its major: the
    /// highest one below it, or the lowest one above it. A version below it is live when the
    /// registry holds it or an earlier step publishes it, because the steps publish in order. A
    /// version above it is live only when the registry holds it.
    pub(super) fn neighbour(&self, document: &Document<'_>, side: Side) -> Result<Option<Address>, String> {
        if document.kind != DocumentKind::Interface {
            return Ok(None);
        }

        let version = *document.version;
        let held = self.index(&document.at.index)?.map(|index| {
            index.versions().filter(|entry| !entry.removed).map(|entry| entry.version).collect::<Vec<_>>()
        });
        let planned = self.catalog.interface_versions(document.id).map(|interface| interface.version);
        let candidates = held.into_iter().flatten().chain(planned.filter(|_| side == Side::Lower));
        let same_major = candidates.filter(|candidate| candidate.major == version.major);
        let neighbour = match side {
            Side::Lower => same_major.filter(|candidate| *candidate < version).max(),
            Side::Higher => same_major.filter(|candidate| *candidate > version).min(),
        };

        neighbour
            .map(|neighbour| place(DocumentKind::Interface, document.id, &neighbour).map(|at| at.version))
            .transpose()
    }
}
