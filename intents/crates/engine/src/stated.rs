//! An interface's stated intent: the intent that the signer gives as an input, such as a multisig
//! proposal's transaction. Its value is the intent's document, and the version accounts of the
//! interface and the implementation that the document names are values that a recipe can pass to
//! its builder (`{inputs.<name>.interface}` and `{inputs.<name>.implementation}`).

use sdp_intents_spec::registry::INDEX_SEED;
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{version_seeds, Address, BaseType, Intent, REGISTRY_PROGRAM};

use crate::borsh::LENGTH_PREFIX;
use crate::documents::Documents;
use crate::pda::find;
use crate::EngineError;

/// The input that holds the stated intent, and the version accounts that its document names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatedVersions {
    pub input: u8,
    pub interface: Address,
    pub implementation: Address,
}

/// The stated intent of an interface, when it has one. A bad document fails as a bad input.
pub(crate) fn stated_versions(documents: &Documents<'_>) -> Result<Option<StatedVersions>, EngineError> {
    let inputs = documents.interface.inputs()?;
    let position =
        inputs.iter().position(|input| input.value_type().is_ok_and(|kind| kind.base == BaseType::StatedIntent));
    let Some(input) = position.and_then(|position| u8::try_from(position).ok()) else { return Ok(None) };

    let intent = Intent::parse(stated_document(documents, input)?).map_err(|_| EngineError::BadInput { input })?;
    let version =
        |kind: DocumentKind, id: &DocumentIdV1| version_address(kind, id).ok_or(EngineError::BadInput { input });

    Ok(Some(StatedVersions {
        input,
        interface: version(DocumentKind::Interface, intent.interface())?,
        implementation: version(DocumentKind::Implementation, intent.implementation())?,
    }))
}

/// The registry's version account of `id`.
pub fn version_address(kind: DocumentKind, id: &DocumentIdV1) -> Option<Address> {
    find(&version_seeds(kind, id)?, &REGISTRY_PROGRAM).map(|derived| derived.address)
}

/// The registry's index account of `id`'s organization and name, which holds its approvals.
pub fn index_address(kind: DocumentKind, id: &DocumentIdV1) -> Option<Address> {
    let kind = [kind.code()];

    find(&[INDEX_SEED, &kind, &id.publisher.0, &id.name_hash], &REGISTRY_PROGRAM).map(|derived| derived.address)
}

/// The document of the stated intent at `input`, without its length.
pub(crate) fn stated_document<'a>(documents: &Documents<'a>, input: u8) -> Result<&'a [u8], EngineError> {
    documents.intent.input(input)?.get(LENGTH_PREFIX..).ok_or(EngineError::BadInput { input })
}
