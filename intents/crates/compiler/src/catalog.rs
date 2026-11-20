use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap};

use sdp_intents_spec::wire::SemverV1;
use sdp_intents_spec::{check_minor_successor, Address, CompatError, Interface};
use serde_json::Value;

use crate::diagnostic::{Code, Diagnostic};
use crate::id::{Id, IdRange};

use crate::circuit::{compile_circuit, CompiledCircuit};
use crate::diagnostic::Report;
use crate::implementation::{compile_implementation, CompiledImplementation};
use crate::intent::{compile_intent, CompiledIntent};
use crate::interface::{compile_interface, CompiledInterface};
use crate::plan::{compile_plan, CompiledPlan};

/// The documents that a file can name from outside itself: the address of each organization, the
/// circuits, the interfaces, and the implementations. Compile the circuits and the interfaces first,
/// then the implementations that name them, then the intents. The catalog keeps each document that compiles.
///
/// The catalog keeps every version of an id, in semver order, and a range resolves to the highest
/// version that it covers. A second document at an id and a version that the catalog holds is an
/// error, unless its bytes are the same.
///
/// The registry derives an organization's address from its name, and the caller supplies it.
#[derive(Debug, Default)]
pub struct Catalog {
    publishers: HashMap<String, Address>,
    interfaces: Versions<CompiledInterface>,
    failed_interfaces: Vec<String>,
    implementations: Versions<CompiledImplementation>,
    circuits: Versions<CompiledCircuit>,
}

/// Each version of each id.
#[derive(Debug)]
struct Versions<T>(BTreeMap<Id, BTreeMap<SemverV1, T>>);

impl<T> Default for Versions<T> {
    fn default() -> Self {
        Self(BTreeMap::new())
    }
}

/// A document that the catalog has compiled, by its id and its version.
pub(crate) trait Versioned {
    fn id(&self) -> &Id;
    fn version(&self) -> SemverV1;
    fn bytes(&self) -> &[u8];
}

/// The catalog holds another document at the same id and version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Duplicate {
    pub id: Id,
    pub version: SemverV1,
}

impl<T: Versioned> Versions<T> {
    fn insert(&mut self, document: T) -> Result<&T, Duplicate> {
        let versions = self.0.entry(document.id().clone()).or_default();

        match versions.entry(document.version()) {
            Entry::Occupied(held) if held.get().bytes() == document.bytes() => Ok(held.into_mut()),
            Entry::Occupied(_) => Err(Duplicate { id: document.id().clone(), version: document.version() }),
            Entry::Vacant(place) => Ok(place.insert(document)),
        }
    }

    fn all(&self) -> impl Iterator<Item = &T> {
        self.0.values().flat_map(BTreeMap::values)
    }

    fn of(&self, id: &Id) -> impl DoubleEndedIterator<Item = &T> {
        self.0.get(id).into_iter().flat_map(BTreeMap::values)
    }

    /// The highest version that `range` covers.
    fn resolve(&self, range: &IdRange) -> Option<&T> {
        self.of(&range.id).rev().find(|document| range.covers(document.version()))
    }

    fn ids(&self) -> Vec<String> {
        self.0.keys().map(Id::to_string).collect()
    }
}

impl Catalog {
    pub fn with_publisher(mut self, organization: &str, address: Address) -> Self {
        self.publishers.insert(organization.to_owned(), address);
        self
    }

    /// An interface with findings is kept as failed, so that each implementation of it gets one
    /// finding that says so, not `unknownInterface`.
    pub fn compile_interface(&mut self, text: &str) -> Result<&CompiledInterface, Report> {
        match compile_interface(text, self) {
            Ok(interface) => {
                self.check_successors(&interface)?;
                self.interfaces.insert(interface).map_err(Duplicate::report)
            }
            Err(report) => {
                self.failed_interfaces.extend(stated_id(text));
                Err(report)
            }
        }
    }

    /// Implementations bind an interface's inputs and outputs by position across its major, so a
    /// version keeps the layout of the version below it in the catalog, and the version above it
    /// keeps its layout. `publish` checks the same against the registry.
    fn check_successors(&self, interface: &CompiledInterface) -> Result<(), Report> {
        let same_major = |other: &&CompiledInterface| other.version.major == interface.version.major;
        let versions: Vec<&CompiledInterface> = self.interfaces.of(&interface.id).filter(same_major).collect();
        let lower = versions.iter().rev().find(|other| other.version < interface.version);
        let higher = versions.iter().find(|other| other.version > interface.version);
        let new =
            Interface::parse(&interface.bytes).map_err(|error| incompatible(interface, CompatError::Spec(error)))?;
        let pairs = [lower.map(|lower| (*lower, true)), higher.map(|higher| (*higher, false))];

        for (other, below) in pairs.into_iter().flatten() {
            let checked = Interface::parse(&other.bytes).map_err(CompatError::Spec).and_then(|other| match below {
                true => check_minor_successor(&other, &new),
                false => check_minor_successor(&new, &other),
            });

            checked.map_err(|error| incompatible(other, error))?;
        }

        Ok(())
    }

    pub fn compile_circuit(&mut self, text: &str) -> Result<&CompiledCircuit, Report> {
        let circuit = compile_circuit(text, self)?;

        self.circuits.insert(circuit).map_err(Duplicate::report)
    }

    /// Every circuit that compiled, by id, then by version.
    pub fn circuits(&self) -> impl Iterator<Item = &CompiledCircuit> {
        self.circuits.all()
    }

    /// The circuit at exactly the version that `pinned` names, such as
    /// `solana.org/privacyRings.confidential@1.0.0`.
    pub(crate) fn circuit(&self, pinned: &IdRange) -> Option<&CompiledCircuit> {
        self.circuits.resolve(pinned).filter(|_| pinned.exact)
    }

    pub(crate) fn circuit_ids(&self) -> Vec<String> {
        self.circuits.all().map(|circuit| format!("{}@{}", circuit.id, circuit.version)).collect()
    }

    pub fn compile_implementation(&mut self, text: &str) -> Result<&CompiledImplementation, Report> {
        let implementation = compile_implementation(text, self)?;

        self.implementations.insert(implementation).map_err(Duplicate::report)
    }

    /// Every interface that compiled, by id, then by version.
    pub fn interfaces(&self) -> impl Iterator<Item = &CompiledInterface> {
        self.interfaces.all()
    }

    /// Every implementation that compiled, by id, then by version.
    pub fn implementations(&self) -> impl Iterator<Item = &CompiledImplementation> {
        self.implementations.all()
    }

    /// Every version of the interface `id`, lowest first.
    pub fn interface_versions(&self, id: &Id) -> impl DoubleEndedIterator<Item = &CompiledInterface> {
        self.interfaces.of(id)
    }

    pub fn compile_intent(&self, text: &str) -> Result<CompiledIntent<'_>, Report> {
        compile_intent(text, self)
    }

    /// A plan request: one or more intents that share the payers and the priority fee.
    pub fn compile_plan(&self, text: &str) -> Result<CompiledPlan<'_>, Report> {
        compile_plan(text, self)
    }

    pub(crate) fn insert_compiled_interface(
        &mut self,
        interface: CompiledInterface,
    ) -> Result<&CompiledInterface, Duplicate> {
        self.interfaces.insert(interface)
    }

    pub(crate) fn insert_compiled_implementation(
        &mut self,
        implementation: CompiledImplementation,
    ) -> Result<&CompiledImplementation, Duplicate> {
        self.implementations.insert(implementation)
    }

    #[cfg(test)]
    pub(crate) fn add_failed_interface(&mut self, id: &str) {
        self.failed_interfaces.push(id.to_owned());
    }

    pub(crate) fn interface_failed(&self, id: &str) -> bool {
        self.failed_interfaces.iter().any(|failed| failed == id)
    }

    /// The highest version of the implementation that `range` covers.
    pub fn implementation(&self, range: &IdRange) -> Option<&CompiledImplementation> {
        self.implementations.resolve(range)
    }

    /// The highest version of the interface that `range` covers.
    pub fn interface(&self, range: &IdRange) -> Option<&CompiledInterface> {
        self.interfaces.resolve(range)
    }

    /// Every version of the implementation `id`, lowest first.
    pub(crate) fn implementation_versions(&self, id: &Id) -> impl DoubleEndedIterator<Item = &CompiledImplementation> {
        self.implementations.of(id)
    }

    pub(crate) fn implementation_ids(&self) -> Vec<String> {
        self.implementations.ids()
    }

    pub(crate) fn publisher(&self, organization: &str) -> Option<Address> {
        self.publishers.get(organization).copied()
    }

    pub(crate) fn publisher_names(&self) -> Vec<&str> {
        let mut names: Vec<&str> = self.publishers.keys().map(String::as_str).collect();
        names.sort_unstable();
        names
    }

    pub(crate) fn interface_ids(&self) -> Vec<String> {
        self.interfaces.ids()
    }
}

fn incompatible(other: &CompiledInterface, error: CompatError) -> Report {
    let message = format!("this version cannot share its major with {}@{}: {error}", other.id, other.version);
    let diagnostic = Diagnostic::new(Code::IncompatibleVersion, "/version", message).help(
        "a minor version keeps every input, output, landed output, and postcondition at its position, and adds only optional inputs",
    );

    Report { diagnostics: vec![diagnostic], syntax: None }
}

impl Duplicate {
    fn report(self) -> Report {
        let message = format!("another document is {}@{}", self.id, self.version);
        let diagnostic = Diagnostic::new(Code::DuplicateVersion, "/version", message)
            .help("a version never changes. Publish a new version.");

        Report { diagnostics: vec![diagnostic], syntax: None }
    }
}

macro_rules! versioned {
    ($($document:ty),*) => {
        $(impl Versioned for $document {
            fn id(&self) -> &Id {
                &self.id
            }

            fn version(&self) -> SemverV1 {
                self.version
            }

            fn bytes(&self) -> &[u8] {
                &self.bytes
            }
        })*
    };
}

versioned!(CompiledInterface, CompiledImplementation, CompiledCircuit);

/// The `id` that a document states, read without compiling it.
fn stated_id(text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;

    value.get("id")?.as_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{edit, publishers, TOKEN_TRANSFER};

    fn at(version: &str) -> String {
        edit(TOKEN_TRANSFER, r#""version": "1.0.0""#, &format!(r#""version": "{version}""#))
    }

    /// Before the catalog kept each version, the file compiled last stood for the id, and
    /// `1.10.0.json` sorts before `1.9.0.json`.
    #[test]
    fn a_range_resolves_to_its_highest_version_in_any_order() {
        let range = IdRange::parse("solana.org/token.transfer@^1").unwrap();

        for order in [["1.9.0", "1.10.0"], ["1.10.0", "1.9.0"]] {
            let mut catalog = publishers();
            for version in order {
                catalog.compile_interface(&at(version)).unwrap();
            }

            assert_eq!(
                catalog.interface(&range).map(|interface| interface.version.to_string()).as_deref(),
                Some("1.10.0")
            );
            assert_eq!(catalog.interfaces().count(), 2);
        }
    }

    #[test]
    fn a_second_document_at_a_version_is_an_error() {
        let mut catalog = publishers();
        catalog.compile_interface(TOKEN_TRANSFER).unwrap();
        catalog.compile_interface(TOKEN_TRANSFER).unwrap();

        let other = edit(TOKEN_TRANSFER, "nothing else leaves", "nothing more leaves");
        assert_eq!(catalog.compile_interface(&other).unwrap_err().codes(), [Code::DuplicateVersion]);
    }

    #[test]
    fn a_minor_version_keeps_the_inputs_that_implementations_bind() {
        let swapped = edit(
            &at("1.1.0"),
            r#"{ "name": "from", "type": "address", "signer": true },
    { "name": "to", "type": "address" },"#,
            r#"{ "name": "to", "type": "address" },
    { "name": "from", "type": "address", "signer": true },"#,
        );
        let optional = edit(
            &at("1.1.0"),
            r#"{ "name": "memo", "type": "string", "optional": true }"#,
            r#"{ "name": "memo", "type": "string", "optional": true }, { "name": "note", "type": "string", "optional": true }"#,
        );

        for (earlier, later) in [(TOKEN_TRANSFER.to_owned(), swapped.clone()), (swapped, TOKEN_TRANSFER.to_owned())] {
            let mut catalog = publishers();
            catalog.compile_interface(&earlier).unwrap();

            assert_eq!(catalog.compile_interface(&later).unwrap_err().codes(), [Code::IncompatibleVersion]);
        }

        let mut catalog = publishers();
        catalog.compile_interface(TOKEN_TRANSFER).unwrap();
        assert!(catalog.compile_interface(&optional).is_ok());
    }
}
