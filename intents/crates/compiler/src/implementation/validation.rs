use sdp_intents_spec::wire::{AccountV1, PostConditionV1};
use sdp_intents_spec::{
    AppliesKind, CheckKind, Interface, Placeholder, RecipeKind, Template, TemplateScope, ValueRef, ValueSource,
};

use crate::diagnostic::{Code, Diagnostic};
use crate::limits;
use crate::post_condition::{read_post_condition, Output};
use crate::reader::Object;
use crate::scope::{Allowed, Names};

use super::{recipe, Build};
/// The input that a postcondition names as a sender or a receiver.
fn post_condition_subject(condition: &PostConditionV1) -> Option<u8> {
    let sender_or_receiver = matches!(
        CheckKind::try_from(condition.check),
        Ok(CheckKind::Inflow | CheckKind::Outflow | CheckKind::NoOtherOutflows | CheckKind::NoOutflow)
    );

    let [subject, ..] = condition.args;

    match ValueRef::try_from(subject) {
        Ok(value) if sender_or_receiver && value.source == ValueSource::Input => Some(value.index),
        _ => None,
    }
}

impl Build<'_, '_> {
    pub(super) fn read_recipe_names(&mut self, object: &mut Object<'_>, recipe: Option<&recipe::Recipe>) {
        if let Some(names) = object.field("names") {
            self.read_names(&names);

            if recipe.is_some_and(|recipe| recipe.kind == RecipeKind::Flow) {
                self.sink.push(
                    Diagnostic::new(Code::InvalidValue, &names.pointer, "a flow has no names")
                        .help("name the address in the implementation of the step that derives it"),
                );
            }
        }
    }

    /// Whether the implementation holds any table of spec 1.3.
    pub(super) fn lands(&self) -> bool {
        !(self.events.is_empty() && self.landed.is_empty() && self.outcomes.is_empty())
    }

    pub(super) fn read_post_conditions(&mut self, object: &mut Object<'_>) {
        let Some(nodes) = object.field("postConditions").and_then(|conditions| conditions.array(self.sink)) else {
            return;
        };
        // An implementation's postcondition can name its accounts, such as a provider's receiving wallet
        // that the implementation pins (`DESIGN.md`, 4.15).
        let account_names = self.account_names.clone();
        let names = Names::new(self.schema, &account_names, Allowed { payers: false, accounts: true, builder: false });

        let conditions: Vec<PostConditionV1> = nodes
            .iter()
            .filter_map(|condition| {
                let output = Output { pool: &mut self.pool, addresses: &mut self.addresses };

                read_post_condition(condition, &names, true, output, self.sink)
            })
            .collect();

        self.post_conditions.extend(conditions);
    }

    /// A read interface takes a static read, a builder, or an endpoint that returns outputs, and only
    /// a read interface takes the first or the last. A read moves nothing, so it has no postcondition.
    pub(super) fn check_read(&mut self, recipe: Option<&recipe::Recipe>, pointer: &str) {
        let Some(recipe) = recipe else { return };
        let read_recipe = matches!(recipe.kind, RecipeKind::Read | RecipeKind::RemoteOutputs);
        let finding = match self.schema.read {
            true if !read_recipe && recipe.kind != RecipeKind::Program => Some((
                "recipe",
                "a read interface takes a `read` recipe, a builder, or an endpoint that returns `outputs`",
            )),
            true if !self.post_conditions.is_empty() => {
                Some(("postConditions", "a read has no postconditions, because it moves nothing"))
            }
            false if read_recipe => Some(("recipe", "only a read interface takes this recipe")),
            _ => None,
        };

        if let Some((key, message)) = finding {
            self.sink.push(Diagnostic::new(Code::InvalidValue, &format!("{pointer}/{key}"), message));
        }
    }

    /// An input that a recipe account takes, where the account is writable or goes to a builder,
    /// can be where value goes. So the signer must read it: the message prints it, an `applies`
    /// check pins it, or a postcondition of the interface or the implementation names it as a
    /// sender or a receiver.
    pub(super) fn check_printed_inputs(&mut self, recipe: RecipeKind, message: &[u8], interface: &[u8], pointer: &str) {
        let reaches_value = |account: &AccountV1| account.writable() || recipe == RecipeKind::Program;
        let account_inputs: Vec<u8> = self
            .accounts
            .iter()
            .filter(|account| reaches_value(account))
            .filter_map(|account| match account.address() {
                Ok(sdp_intents_spec::AddressSource::Value(value)) if value.source == ValueSource::Input => {
                    Some(value.index)
                }
                _ => None,
            })
            .collect();
        let interface_conditions = Interface::parse(interface).and_then(|interface| interface.post_conditions());
        let conditions = self.post_conditions.iter().chain(interface_conditions.unwrap_or_default());
        let subjects: Vec<u8> = conditions.filter_map(post_condition_subject).collect();
        let printed: Vec<u8> = Template::parse(message, TemplateScope::VALUES)
            .map(|template| {
                let placeholders = template.placeholders().filter_map(|placeholder| match placeholder {
                    Ok(Placeholder::Input(index)) => Some(index),
                    _ => None,
                });

                placeholders.collect()
            })
            .unwrap_or_default();
        let pinned = |index: u8| {
            self.applies.iter().any(|applies| {
                applies.kind == u8::from(AppliesKind::InputEquals)
                    && ValueRef::try_from(applies.value).is_ok_and(|value| value.index == index)
            })
        };

        let unprinted = account_inputs
            .into_iter()
            .filter(|index| !printed.contains(index) && !subjects.contains(index) && !pinned(*index));
        let names: Vec<String> = unprinted
            .filter_map(|index| self.schema.inputs.get(usize::from(index)).map(|field| field.name.clone()))
            .collect();

        for name in names {
            self.sink.push(
                Diagnostic::new(
                    Code::UnprintedWritableInput,
                    &format!("{pointer}/message"),
                    format!("the recipe takes `{{inputs.{name}}}` as an account that value can reach, and the signer never reads it"),
                )
                .help(format!("print `{{inputs.{name}}}` in the message, pin it with `applies`, or name it in a postcondition")),
            );
        }
    }

    pub(super) fn check_invocations(&mut self, recipe: Option<&recipe::Recipe>, pointer: &str) {
        let unbuilt = !self.schema.read
            && recipe.is_some_and(|recipe| {
                matches!(recipe.kind, RecipeKind::Remote | RecipeKind::RemoteTransaction | RecipeKind::Shielded)
            });
        let invokes_only =
            self.post_conditions.iter().any(|condition| condition.check == u8::from(CheckKind::InvokesOnly));

        if unbuilt && !invokes_only {
            self.sink.push(
                Diagnostic::new(
                    Code::MissingKey,
                    pointer,
                    "a remote or shielded recipe needs an `invokesOnly` postcondition",
                )
                .help("list every program that the endpoint's or the spend's instructions can call"),
            );
        }
    }

    pub(super) fn check_limits(&mut self, pointer: &str) {
        let counts = [
            ("applies checks", self.applies.len(), limits::APPLIES),
            ("post conditions", self.post_conditions.len(), limits::POST_CONDITIONS),
            ("addresses", self.addresses.as_slice().len(), limits::ADDRESSES),
            ("accounts", self.accounts.len(), limits::ACCOUNTS),
            ("seeds", self.seeds.len(), limits::SEEDS),
            ("instructions", self.instructions.len(), limits::INSTRUCTIONS),
            ("instruction accounts", self.instruction_accounts.len(), limits::INSTRUCTION_ACCOUNTS),
            ("segments", self.segments.len(), limits::SEGMENTS),
            ("steps", self.steps.len(), limits::STEPS),
            ("step inputs", self.step_inputs.len(), limits::STEP_INPUTS),
            ("conditions", self.conditions.len(), limits::CONDITIONS),
            ("events", self.events.len(), limits::EVENTS),
            ("event filters", self.event_filters.len(), limits::EVENT_FILTERS),
            ("outcomes", self.outcomes.len(), limits::OUTCOMES),
            ("outcome outputs", self.outcome_outputs.len(), limits::OUTCOME_OUTPUTS),
            ("names", self.names.len(), limits::NAMES),
        ];

        counts.into_iter().for_each(|(what, count, limit)| limits::check(self.sink, pointer, what, count, limit));
    }
}
