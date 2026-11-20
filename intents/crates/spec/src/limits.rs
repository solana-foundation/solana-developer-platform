//! The limits of `DESIGN.md` 4.9. The compiler and the registry's `publish` both check them here,
//! so the two cannot disagree. A document that needs more uses a builder.
//!
//! Each check destructures every fixed part with no `..`, so a table that a later minor version
//! adds does not compile until it has a limit.

use crate::implementation::{FlowDocV1, LandedDocV1, NamesDocV1, ReadDocV1};
use crate::interface::{InterfaceExtensionV1, InterfaceLandedV1, InterfaceSuggestionsV1};
use crate::region::Region;
use crate::wire::{CircuitDocV1, ImplementationDocV1, InterfaceDocV1};
use crate::{Circuit, Implementation, Interface, PoolRefV1, RecipeKind, SpecError, TableRefV1};

pub const DOCUMENT_BYTES: usize = 10_000;
pub const POOL_BYTES: usize = 4_096;
pub const TEMPLATE_BYTES: usize = 256;
pub const INPUTS: usize = 16;
pub const OUTPUTS: usize = 8;
pub const POST_CONDITIONS: usize = 8;
pub const LITERALS: usize = 16;
pub const APPLIES: usize = 4;
pub const ADDRESSES: usize = 32;
pub const ACCOUNTS: usize = 32;
pub const SEEDS: usize = 32;
pub const INSTRUCTIONS: usize = 12;
/// The accounts of every instruction together. One account can appear in several instructions.
pub const INSTRUCTION_ACCOUNTS: usize = 128;
pub const SEGMENTS: usize = 48;
pub const NAMES: usize = 32;
pub const STEPS: usize = 8;
pub const STEP_INPUTS: usize = 128;
pub const CONDITIONS: usize = 16;
pub const EVENTS: usize = 8;
pub const EVENT_FIELDS: usize = 64;
pub const EVENT_TYPES: usize = 64;
pub const EVENT_FILTERS: usize = 16;
pub const OUTCOMES: usize = 4;
pub const OUTCOME_OUTPUTS: usize = 32;
pub const SOURCES: usize = 8;

/// A count over its limit. `what` names the counted things, such as `accounts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Exceeded {
    pub what: &'static str,
    pub count: usize,
    pub limit: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitError {
    Spec(SpecError),
    Exceeded(Exceeded),
}

impl From<SpecError> for LimitError {
    fn from(error: SpecError) -> Self {
        Self::Spec(error)
    }
}

/// A table's entries, a pool range's bytes, or a template's bytes, and its limit.
struct Bound {
    what: &'static str,
    count: usize,
    limit: usize,
}

impl Bound {
    fn table(what: &'static str, table: TableRefV1, limit: usize) -> Self {
        Self { what, count: usize::from(table.count), limit }
    }

    fn bytes(what: &'static str, range: PoolRefV1, limit: usize) -> Self {
        Self { what, count: usize::from(range.len.get()), limit }
    }

    fn check(self) -> Result<(), LimitError> {
        match self.count <= self.limit {
            true => Ok(()),
            false => Err(LimitError::Exceeded(Exceeded { what: self.what, count: self.count, limit: self.limit })),
        }
    }
}

fn check_all(bounds: impl IntoIterator<Item = Bound>) -> Result<(), LimitError> {
    bounds.into_iter().try_for_each(Bound::check)
}

pub fn check_interface(interface: &Interface<'_>) -> Result<(), LimitError> {
    let InterfaceDocV1 {
        header: _,
        id: _,
        name,
        display,
        inputs,
        outputs,
        post_conditions,
        addresses,
        literals,
        pool,
        flags: _,
    } = *interface.fixed();

    check_all([
        Bound::bytes("bytes of the name", name, TEMPLATE_BYTES),
        Bound::bytes("bytes of the display", display, TEMPLATE_BYTES),
        Bound::table("inputs", inputs, INPUTS),
        Bound::table("outputs", outputs, OUTPUTS),
        Bound::table("post conditions", post_conditions, POST_CONDITIONS),
        Bound::table("addresses", addresses, ADDRESSES),
        Bound::table("literals", literals, LITERALS),
        Bound::bytes("bytes in the pool", pool, POOL_BYTES),
    ])?;

    if let Some(InterfaceExtensionV1 { output_amount_mints }) = interface.extension_fields()?.copied() {
        Bound::table("output displays", output_amount_mints, OUTPUTS).check()?;
    }

    if let Some(InterfaceLandedV1 { landed_outputs }) = interface.landed_fields()?.copied() {
        Bound::table("landed outputs", landed_outputs, OUTPUTS).check()?;
    }

    if let Some(InterfaceSuggestionsV1 { owner: _, name, input_kinds }) = interface.suggestions()?.copied() {
        check_all([
            Bound::bytes("bytes of the suggestions' name", name, TEMPLATE_BYTES),
            Bound::table("input kinds", input_kinds, INPUTS),
        ])?;
    }

    interface.post_conditions()?.iter().try_for_each(|condition| {
        Bound::bytes("bytes of a postcondition's message", condition.message, TEMPLATE_BYTES).check()
    })
}

pub fn check_implementation(implementation: &Implementation<'_>) -> Result<(), LimitError> {
    let ImplementationDocV1 {
        header: _,
        id: _,
        implements: _,
        cluster: _,
        recipe_kind: _,
        name,
        message,
        url,
        applies,
        post_conditions,
        addresses,
        accounts,
        seeds,
        instructions,
        instruction_accounts,
        segments,
        output_bindings,
        literals,
        pool,
    } = *implementation.fixed();

    check_all([
        Bound::bytes("bytes of the name", name, TEMPLATE_BYTES),
        Bound::bytes("bytes of the message", message, TEMPLATE_BYTES),
        Bound::bytes("bytes of the URL", url, TEMPLATE_BYTES),
        Bound::table("applies checks", applies, APPLIES),
        Bound::table("post conditions", post_conditions, POST_CONDITIONS),
        Bound::table("addresses", addresses, ADDRESSES),
        Bound::table("accounts", accounts, ACCOUNTS),
        Bound::table("seeds", seeds, SEEDS),
        Bound::table("instructions", instructions, INSTRUCTIONS),
        Bound::table("instruction accounts", instruction_accounts, INSTRUCTION_ACCOUNTS),
        Bound::table("segments", segments, SEGMENTS),
        Bound::table("output bindings", output_bindings, OUTPUTS),
        Bound::table("literals", literals, LITERALS),
        Bound::bytes("bytes in the pool", pool, POOL_BYTES),
    ])?;

    check_recipe_extension(implementation)?;
    check_names(implementation)?;
    check_landed(implementation)?;

    implementation.post_conditions()?.iter().try_for_each(|condition| {
        Bound::bytes("bytes of a postcondition's message", condition.message, TEMPLATE_BYTES).check()
    })
}

fn check_recipe_extension(implementation: &Implementation<'_>) -> Result<(), LimitError> {
    match implementation.recipe()? {
        RecipeKind::Flow => {
            let Some(FlowDocV1 { steps, step_inputs, conditions, max_tier: _ }) = implementation.flow()?.copied()
            else {
                return Err(SpecError::BadRecipe.into());
            };

            check_all([
                Bound::table("steps", steps, STEPS),
                Bound::table("step inputs", step_inputs, STEP_INPUTS),
                Bound::table("conditions", conditions, CONDITIONS),
            ])?;

            implementation.conditions()?.iter().try_for_each(|condition| {
                Bound::bytes("bytes of a condition's message", condition.message, TEMPLATE_BYTES).check()
            })
        }
        RecipeKind::Read => {
            let ReadDocV1 { outputs } = *Region::new(implementation.extension()).fixed::<ReadDocV1>(0)?;

            Bound::table("read outputs", outputs, OUTPUTS).check()
        }
        RecipeKind::Static
        | RecipeKind::Program
        | RecipeKind::Remote
        | RecipeKind::RemoteTransaction
        | RecipeKind::RemoteOutputs
        | RecipeKind::Shielded => Ok(()),
    }
}

fn check_names(implementation: &Implementation<'_>) -> Result<(), LimitError> {
    if let Some(NamesDocV1 { names }) = implementation.names_fixed()?.copied() {
        Bound::table("names", names, NAMES).check()?;
    }

    implementation
        .names()?
        .iter()
        .try_for_each(|name| Bound::bytes("bytes of a name's label", name.label, TEMPLATE_BYTES).check())
}

fn check_landed(implementation: &Implementation<'_>) -> Result<(), LimitError> {
    let Some(doc) = implementation.landed_doc()?.copied() else { return Ok(()) };
    let LandedDocV1 { events, event_fields, event_types, landed, event_filters, outcomes, outcome_outputs } = doc;

    check_all([
        Bound::table("events", events, EVENTS),
        Bound::table("event fields", event_fields, EVENT_FIELDS),
        Bound::table("event types", event_types, EVENT_TYPES),
        Bound::table("landed outputs", landed, OUTPUTS),
        Bound::table("event filters", event_filters, EVENT_FILTERS),
        Bound::table("outcomes", outcomes, OUTCOMES),
        Bound::table("outcome outputs", outcome_outputs, OUTCOME_OUTPUTS),
    ])
}

pub fn check_circuit(circuit: &Circuit<'_>) -> Result<(), LimitError> {
    let CircuitDocV1 {
        header: _,
        id: _,
        name,
        protocol: _,
        proof_system: _,
        proving_keys: _,
        module: _,
        sources,
        pool,
    } = *circuit.fixed();

    check_all([
        Bound::bytes("bytes of the name", name, TEMPLATE_BYTES),
        Bound::table("sources", sources, SOURCES),
        Bound::bytes("bytes in the pool", pool, POOL_BYTES),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Fixture;

    #[test]
    fn every_table_has_a_limit() {
        let mut fixture = Fixture::system_transfer();
        assert_eq!(check_implementation(&Implementation::parse(&fixture.build()).unwrap()), Ok(()));

        fixture.instruction_accounts = vec![0; INSTRUCTION_ACCOUNTS + 1];
        let bytes = fixture.build();
        let error = check_implementation(&Implementation::parse(&bytes).unwrap());

        assert_eq!(
            error,
            Err(LimitError::Exceeded(Exceeded {
                what: "instruction accounts",
                count: INSTRUCTION_ACCOUNTS + 1,
                limit: INSTRUCTION_ACCOUNTS
            }))
        );
    }
}
