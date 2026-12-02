//! Compiles an implementation against its interface.

mod accounts;
mod applies;
mod cluster;
mod compile;
mod flow;
mod landed;
mod names;
mod read;
mod recipe;
mod segments;
#[cfg(test)]
mod tests;
mod validation;
mod write;

pub(crate) use cluster::{cluster_text, read_cluster};
pub(crate) use compile::compile_implementation;

pub use write::guarantee_text;

use sdp_intents_spec::wire::{
    AccountV1, AppliesV1, ConditionV1, DocumentIdV1, EventFilterV1, InstructionV1, LandedV1, NameV1, OutcomeOutputV1,
    OutcomeV1, OutputBindingV1, PostConditionV1, ReadOutputV1, SegmentV1, SemverV1, StepInputV1, StepV1,
};

use sdp_intents_spec::RecipeKind;

use crate::catalog::Catalog;
use crate::envelope::spec_of_minor;
use crate::event_layout::EventLayout;
use crate::id::Id;
use crate::limits;
use crate::reader::Sink;
use crate::scope::Schema;
use crate::writer::{AddressTable, Pool};

pub(crate) use flow::SUBMITTERS;

/// An implementation in binary form, with the parts of it that an intent names.
#[derive(Clone, Debug)]
pub struct CompiledImplementation {
    pub id: Id,
    pub version: SemverV1,
    pub document_id: DocumentIdV1,
    /// The interface, at the lowest version that the implementation implements.
    pub implements: DocumentIdV1,
    pub bytes: Vec<u8>,
}

/// The tables of one implementation, as the compile adds to them. The steps are methods in the files of
/// this module.
struct Build<'c, 's> {
    schema: &'c Schema,
    catalog: &'c Catalog,
    sink: &'s mut Sink,
    pool: Pool,
    addresses: AddressTable,
    accounts: Vec<AccountV1>,
    account_names: Vec<String>,
    seeds: Vec<SegmentV1>,
    segments: Vec<SegmentV1>,
    instructions: Vec<InstructionV1>,
    instruction_accounts: Vec<u8>,
    applies: Vec<AppliesV1>,
    post_conditions: Vec<PostConditionV1>,
    output_bindings: Vec<OutputBindingV1>,
    names: Vec<NameV1>,
    read_outputs: Vec<ReadOutputV1>,
    steps: Vec<StepV1>,
    step_inputs: Vec<StepInputV1>,
    conditions: Vec<ConditionV1>,
    flow_tier: u8,
    step_documents: Vec<flow::StepCompiled<'c>>,
    events: Vec<EventLayout>,
    event_programs: Vec<landed::PendingProgram>,
    landed: Vec<LandedV1>,
    event_filters: Vec<EventFilterV1>,
    outcomes: Vec<OutcomeV1>,
    outcome_outputs: Vec<OutcomeOutputV1>,
}

/// Which later minor versions an implementation's fields need.
#[derive(Clone, Copy)]
pub(crate) struct Later {
    pub(crate) spec_1_2: bool,
    pub(crate) spec_1_3: bool,
    pub(crate) spec_1_5: bool,
}

impl Later {
    /// A stable build states spec 1.5, which adds it. An implementation with events, landed outputs,
    /// or outcomes states spec 1.3, which adds them.
    /// One with names or a stated payer states spec 1.2. A flow, a shielded recipe, and a static read
    /// state spec 1.1, which adds their extension, and every other implementation states 1.0.
    pub(crate) fn spec(self, recipe: RecipeKind) -> &'static str {
        let extended = matches!(recipe, RecipeKind::Flow | RecipeKind::Shielded | RecipeKind::Read);

        spec_of_minor(match (self.spec_1_5, self.spec_1_3, self.spec_1_2, extended) {
            (true, _, _, _) => 5,
            (false, true, _, _) => 3,
            (false, false, true, _) => 2,
            (false, false, false, true) => 1,
            (false, false, false, false) => 0,
        })
    }
}

impl<'c, 's> Build<'c, 's> {
    fn new(schema: &'c Schema, catalog: &'c Catalog, sink: &'s mut Sink) -> Self {
        Self {
            schema,
            catalog,
            sink,
            pool: Pool::default(),
            addresses: AddressTable::default(),
            accounts: Vec::new(),
            account_names: Vec::new(),
            seeds: Vec::new(),
            segments: Vec::new(),
            instructions: Vec::new(),
            instruction_accounts: Vec::new(),
            applies: Vec::new(),
            post_conditions: Vec::new(),
            output_bindings: Vec::new(),
            names: Vec::new(),
            read_outputs: Vec::new(),
            steps: Vec::new(),
            step_inputs: Vec::new(),
            conditions: Vec::new(),
            flow_tier: 0,
            step_documents: Vec::new(),
            events: Vec::new(),
            event_programs: Vec::new(),
            landed: Vec::new(),
            event_filters: Vec::new(),
            outcomes: Vec::new(),
            outcome_outputs: Vec::new(),
        }
    }

    /// `value` as a `u8`, or a finding. Every index that the build narrows goes through it.
    fn fit(&mut self, value: usize, what: &str) -> Option<u8> {
        limits::fit_u8(value, "", what, self.sink)
    }

    /// The entries `first..end` of a table, or a finding.
    fn range(&mut self, first: usize, end: usize, what: &str) -> Option<sdp_intents_spec::wire::RangeV1> {
        match sdp_intents_spec::wire::RangeV1::try_new(first, end) {
            Ok(range) => Some(range),
            Err(_) => {
                limits::check(self.sink, "", what, end, usize::from(u8::MAX));
                None
            }
        }
    }
}
