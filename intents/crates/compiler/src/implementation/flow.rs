//! A flow recipe (`DESIGN.md`, 4.19): steps that each name an interface, with conditions on chain
//! state. A step input or a condition argument is a reference to the flow's own inputs or payers,
//! or a fact of a step's plan, such as `{steps.pay.plan.nullifiers}`.

use sdp_intents_spec::wire::{
    ConditionV1, DocumentRefV1, EventFilterV1, OutcomeOutputV1, OutcomeV1, StepInputV1, StepV1, ValueRefV1,
    NO_CONDITION, STEP_FACT_NULLIFIERS,
};
use sdp_intents_spec::{BaseType, ConditionKind, EventCondition, RecipeKind, StepValue, Submitter, ValueSource};

use super::recipe::Recipe;
use super::Build;
use crate::diagnostic::{Code, Diagnostic};
use crate::envelope::reported;
use crate::id::IdRange;
use crate::reader::{list, Node, Object};
use crate::reference::{parse_value, ValueText};
use crate::resolve::{read_implementation, read_interface};
use crate::scope::{Allowed, Field, Names};
use crate::template::compile_template;

const CONDITIONS: [&str; 5] = ["exists", "balance", "privateBalance", "spent", "event"];
/// The keys of an outcome beside its condition.
const OUTCOME_KEYS: [&str; 2] = ["message", "outputs"];
/// The JSON name of each submitter that a step can state. A step with no `submitter` is `Signer`.
pub(crate) const SUBMITTERS: [(&str, Submitter); 2] = [("owner", Submitter::Owner), ("anyone", Submitter::Anyone)];
/// The start of a reference to a step, and the end of a reference to its nullifiers.
const STEP_REFERENCE: &str = "\x7bsteps.";
const NULLIFIERS_END: &str = ".plan.nullifiers\x7d";

/// What a condition argument must name.
#[derive(Clone, Copy)]
enum Want {
    Address,
    Mint,
    Amount,
}

impl<'c> Build<'c, '_> {
    /// `{ "steps": [ … ] }`. Every step's name is known before any step reads, so a condition can
    /// name its own step's plan.
    pub(super) fn read_flow(&mut self, object: &mut Object<'_>) -> Option<Recipe> {
        let steps = object.required("steps", self.sink).and_then(|steps| steps.array(self.sink))?;
        let names: Vec<String> = steps
            .iter()
            .map(|step| step.value.get("name").and_then(|name| name.as_str()).unwrap_or_default().to_owned())
            .collect();

        if steps.is_empty() {
            self.sink.push(Diagnostic::new(Code::MissingKey, object.pointer(), "a flow has at least one step"));
        }

        // `progress` and conditions name a step by its name, so two steps cannot share one.
        names
            .iter()
            .enumerate()
            .filter(|(position, name)| names.iter().take(*position).any(|earlier| earlier == *name))
            .for_each(|(position, name)| {
                self.sink.push(Diagnostic::new(
                    Code::DuplicateName,
                    &format!("{}/steps/{position}/name", object.pointer()),
                    format!("another step is named `{name}`"),
                ));
            });

        steps.iter().zip(0u8..).for_each(|(step, position)| self.read_step(step, position, &names));

        if let Some(outcomes) = object.field("outcomes") {
            self.read_outcomes(&outcomes, &names);
        }

        Some(Recipe { kind: RecipeKind::Flow, url: Vec::new(), shielded: None, stable_build: false })
    }

    /// `{ "<name>": { <condition>, "message"?: …, "outputs"?: { "<landed output>": "{event.<path>}" } } }`.
    /// The flow is done with the first outcome whose condition holds, and reports its outputs.
    fn read_outcomes(&mut self, node: &Node<'_>, steps: &[String]) {
        let Some(mut object) = node.object(self.sink) else { return };
        let names: Vec<String> = node.value.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();

        for name in names {
            let Some(outcome) = object.field(&name) else { continue };

            if let Some(entry) = self.read_outcome(&name, &outcome, steps) {
                self.outcomes.push(entry);
            }
        }

        object.finish(self.sink);
    }

    fn read_outcome(&mut self, name: &str, node: &Node<'_>, steps: &[String]) -> Option<OutcomeV1> {
        let mut object = node.object(self.sink)?;
        let outputs = object.field("outputs");
        let bound: Vec<String> = outputs
            .as_ref()
            .and_then(|outputs| outputs.value.as_object())
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        let read = self.read_condition_in(&mut object, steps, ConditionPlace::Outcome { landed: &bound });
        object.finish(self.sink);

        let ReadCondition { index, event } = read?;
        let first = self.outcome_outputs.len();

        if let Some(outputs) = outputs {
            self.read_outcome_outputs(&outputs, event)?;
        }

        Some(OutcomeV1 {
            name: self.pool.add(name.as_bytes()),
            condition: index,
            outputs: self.range(first, self.outcome_outputs.len(), "outcome outputs")?,
        })
    }

    fn read_outcome_outputs(&mut self, node: &Node<'_>, event: Option<u8>) -> Option<()> {
        let mut object = node.object(self.sink)?;
        let names: Vec<String> = node.value.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();
        let mut read = Some(());

        for name in names {
            let Some(value) = object.field(&name) else { continue };
            let entry = self.read_outcome_output(&name, &value, event);
            read = read.and(entry.map(|entry| self.outcome_outputs.push(entry)));
        }

        object.finish(self.sink);
        read
    }

    /// A landed output of the interface, from a field of the outcome's event.
    fn read_outcome_output(&mut self, name: &str, node: &Node<'_>, event: Option<u8>) -> Option<OutcomeOutputV1> {
        let Some(event) = event.and_then(|event| self.events.get(usize::from(event))) else {
            self.sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, "only an event condition gives outputs")
                    .help("an outcome's outputs are fields of the event that its condition matched"),
            );
            return None;
        };
        let landed = self.schema.landed.iter().position(|field| field.name == name);
        let Some((output, field)) =
            landed.and_then(|index| Some((u8::try_from(index).ok()?, self.schema.landed.get(index)?)))
        else {
            self.sink.push(Diagnostic::new(
                Code::UnknownReference,
                &node.pointer,
                format!("the interface has no landed output `{name}`"),
            ));
            return None;
        };
        let text = node.str(self.sink)?;
        let path = match parse_value(text) {
            Ok(ValueText::Reference(reference)) if reference.scope == crate::reference::Scope::Event => reference.name,
            _ => {
                self.sink.push(
                    Diagnostic::new(Code::InvalidValue, &node.pointer, "an outcome's output is a field of its event")
                        .help("name it as `{event.<path>}`, such as `{event.amount}`"),
                );
                return None;
            }
        };
        let fits = match event.path_type(path) {
            Ok(base) => super::landed::fits_output(base, field.shape.value_type),
            Err(reason) => {
                self.sink.push(Diagnostic::new(Code::UnknownReference, &node.pointer, reason));
                return None;
            }
        };

        if !fits {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!(
                    "`{text}` does not fit the landed output `{name}`, a `{}`",
                    crate::value_type::name(field.shape.value_type.base)
                ),
            ));
            return None;
        }

        Some(OutcomeOutputV1 { output, path: self.pool.add(path.as_bytes()) })
    }

    fn read_step(&mut self, node: &Node<'_>, position: u8, steps: &[String]) {
        let Some(mut object) = node.object(self.sink) else {
            return;
        };
        let pointer = object.pointer().to_owned();
        let name = object.required("name", self.sink).and_then(|name| name.str(self.sink).map(str::to_owned));
        let intent = object.required("intent", self.sink).and_then(|intent| self.read_step_intent(&intent, position));
        let ready = object.field("ready").map(|ready| self.read_condition(&ready, steps, position));
        let done = object.field("done").map(|done| self.read_condition(&done, steps, position));
        let recover = object.field("recover").and_then(|recover| self.read_step_intent(&recover, position));
        let submitter = object.field("submitter").map(|submitter| self.read_submitter(&submitter));
        object.finish(self.sink);

        let (Some(name), Some(intent)) = (name, intent) else {
            return;
        };

        // A caller pins each implementation, because implementations of one interface can promise
        // different things, so a step and its recovery pin their own too.
        let unpinned = [("intent", Some(&intent)), ("recover", recover.as_ref())]
            .into_iter()
            .filter_map(|(key, intent)| Some((key, intent?)))
            .filter(|(_, intent)| intent.implementation.is_empty());

        for (key, _) in unpinned {
            self.sink.push(
                Diagnostic::new(Code::MissingKey, &format!("{pointer}/{key}"), "the step names no implementation")
                    .help("pin the implementation that the step runs, such as `\"implementation\": \"solana.org/system.token.transfer@^1\"`"),
            );
        }

        let recover = recover.unwrap_or_default();
        let condition = |index: Option<Option<u8>>| index.flatten().unwrap_or(NO_CONDITION);

        self.steps.push(StepV1 {
            name: self.pool.add(name.as_bytes()),
            interface: intent.interface,
            implementation: intent.implementation,
            inputs: intent.inputs,
            ready: condition(ready),
            done: condition(done),
            recover: recover.interface,
            recover_implementation: recover.implementation,
            recover_inputs: recover.inputs,
            submitter: submitter.flatten().unwrap_or(Submitter::Signer).into(),
        });
    }

    /// `{ "interface": "…@^1", "implementation": "…@^1", "inputs": { … } }`. A step's intent pins its
    /// implementation. An optional input of the interface is optional.
    fn read_step_intent(&mut self, node: &Node<'_>, position: u8) -> Option<StepIntent> {
        let mut object = node.object(self.sink)?;
        let interface = object.required("interface", self.sink).and_then(|node| {
            let found = read_interface(&node, self.catalog, self.sink)?;

            Some((found.interface, found.lowest))
        });
        let implementation = object.field("implementation");
        let inputs = object.required("inputs", self.sink);
        object.finish(self.sink);

        let (interface, lowest) = interface?;
        let implementation = match implementation {
            Some(node) => {
                let pinned = self.read_pinned_implementation(&node, interface)?;
                self.step_documents.push(StepCompiled { interface, implementation: pinned.compiled });

                pinned.reference
            }
            None => DocumentRefV1::default(),
        };
        let inputs = self.read_step_inputs(&inputs?, &interface.schema.inputs, position)?;

        Some(StepIntent {
            interface: DocumentRefV1 {
                id: sdp_intents_spec::wire::DocumentIdV1 { version: lowest, ..interface.document_id },
                name: self.pool.add(interface.id.name.as_bytes()),
            },
            implementation,
            inputs,
        })
    }

    fn read_pinned_implementation(
        &mut self,
        node: &Node<'_>,
        interface: &crate::interface::CompiledInterface,
    ) -> Option<Pinned<'c>> {
        let lowest = reported(IdRange::parse(node.str(self.sink)?), node, self.sink)?.lowest;
        let implementation = read_implementation(node, self.catalog, self.sink)?;
        let implements = implementation.implements;

        if implements.publisher != interface.document_id.publisher
            || implements.name_hash != interface.document_id.name_hash
        {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!("`{}` does not implement `{}`", implementation.id, interface.id),
            ));

            return None;
        }

        // The catalog's version stands for the range. The service refuses a later version above the
        // flow's tier, so a step publisher cannot raise it. A step is not a flow, so its kind fixes
        // its tier.
        let step_tier = sdp_intents_spec::Implementation::parse(&implementation.bytes)
            .and_then(|step| step.fixed_tier()?.ok_or(sdp_intents_spec::SpecError::BadRecipe));

        match step_tier {
            Ok(tier) => self.flow_tier = self.flow_tier.max(tier),
            Err(error) => {
                self.sink.push(Diagnostic::new(
                    Code::Internal,
                    &node.pointer,
                    format!("`{}` has no tier: {error}", implementation.id),
                ));
            }
        }

        Some(Pinned {
            reference: DocumentRefV1 {
                id: sdp_intents_spec::wire::DocumentIdV1 { version: lowest, ..implementation.document_id },
                name: self.pool.add(implementation.id.name.as_bytes()),
            },
            compiled: implementation,
        })
    }

    /// One value for each input of the step's interface, in its order.
    fn read_step_inputs(
        &mut self,
        node: &Node<'_>,
        fields: &[Field],
        position: u8,
    ) -> Option<sdp_intents_spec::wire::RangeV1> {
        let mut object = node.object(self.sink)?;
        let values: Vec<Option<StepInputV1>> = fields
            .iter()
            .map(|field| {
                let value = match object.field(&field.name) {
                    Some(value) => self.read_step_value(&value, field, position)?,
                    None if field.shape.optional => ValueRefV1::default(),
                    None => {
                        self.sink.push(Diagnostic::new(
                            Code::MissingKey,
                            object.pointer(),
                            format!("the step gives no value for the input `{}`", field.name),
                        ));

                        return None;
                    }
                };

                Some(StepInputV1 { name: self.pool.add(field.name.as_bytes()), value })
            })
            .collect();
        object.finish(self.sink);

        let values: Vec<StepInputV1> = values.into_iter().collect::<Option<_>>()?;
        let first = self.step_inputs.len();
        self.step_inputs.extend(values);

        self.range(first, self.step_inputs.len(), "step inputs")
    }

    /// A step input names one of the flow's inputs or payers, of the same type as the step's input.
    fn read_step_value(&mut self, node: &Node<'_>, field: &Field, position: u8) -> Option<ValueRefV1> {
        let text = node.str(self.sink)?;

        if text.starts_with(STEP_REFERENCE) {
            self.sink.push(
                Diagnostic::new(Code::ReferenceNotAllowed, &node.pointer, "a step input cannot name another step yet")
                    .help(format!("step {position} can name the flow's inputs and payers")),
            );

            return None;
        }

        let resolved = self.resolve_flow_reference(node, text)?;
        let (given, wanted) = (resolved.shape.value_type, field.shape.value_type);
        let compatible = given.array == wanted.array
            && (given.base == wanted.base || is_address(given.base) && is_address(wanted.base));

        if !compatible {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!(
                    "`{text}` is a `{}`, and the input `{}` is a `{}`",
                    crate::value_type::name(given.base),
                    field.name,
                    crate::value_type::name(wanted.base)
                ),
            ));

            return None;
        }

        Some(resolved.value)
    }

    /// `{ "<kind>": …, "message": "…" }`, with one kind of `CONDITIONS`.
    fn read_condition(&mut self, node: &Node<'_>, steps: &[String], position: u8) -> Option<u8> {
        let mut object = node.object(self.sink)?;
        let read = self.read_condition_in(&mut object, steps, ConditionPlace::Step(position));
        object.finish(self.sink);

        read.map(|read| read.index)
    }

    /// The condition that `object` names by its one key outside the place's other keys. An event
    /// condition's message can name the event's fields, and an outcome's the landed outputs it gives.
    fn read_condition_in(
        &mut self,
        object: &mut Object<'_>,
        steps: &[String],
        place: ConditionPlace<'_>,
    ) -> Option<ReadCondition> {
        let others: &[&str] = match place {
            ConditionPlace::Step(_) => &["message"],
            ConditionPlace::Outcome { .. } => &OUTCOME_KEYS,
        };
        let kind = object.only_key_outside(others).filter(|key| CONDITIONS.contains(key)).map(str::to_owned);

        let Some(kind) = kind else {
            self.sink.push(
                Diagnostic::new(Code::MissingKey, object.pointer(), "a condition names one kind")
                    .help(format!("the kinds are {}", list(&CONDITIONS))),
            );
            return None;
        };

        let body = object.required(&kind, self.sink)?;

        if kind == "event" && place == ConditionPlace::Step(0) {
            self.sink.push(
                Diagnostic::new(Code::InvalidValue, &body.pointer, "the first step cannot wait for an event")
                    .help("an event condition searches only the transactions after a step of the flow lands"),
            );
        }

        let (condition, event) = match kind.as_str() {
            "exists" => (self.read_exists(&body), None),
            "balance" => (self.read_balance(&body, ConditionKind::Balance), None),
            "privateBalance" => (self.read_balance(&body, ConditionKind::PrivateBalance), None),
            "event" => match self.read_event_condition(&body) {
                Some((condition, event)) => (Some(condition), Some(event)),
                None => (None, None),
            },
            _ => (self.read_spent(&body, steps), None),
        };
        let landed = match place {
            ConditionPlace::Outcome { landed } => landed,
            ConditionPlace::Step(_) => &[],
        };
        let message = object.field("message").and_then(|message| {
            let names = Names {
                event: event.and_then(|event| self.events.get(usize::from(event))),
                landed,
                ..Names::new(self.schema, &[], Allowed { payers: true, accounts: false, builder: false })
            };

            compile_template(&message, &names, self.sink)
        });

        let condition = ConditionV1 { message: self.pool.add(&message.unwrap_or_default()), ..condition? };
        let index = self.fit(self.conditions.len(), "conditions")?;
        self.conditions.push(condition);

        Some(ReadCondition { index, event })
    }

    /// `{ "name": "<Name>", "where": { "<path>": <value>, … } }`. The filters name at least one
    /// address field, which the checker searches the transaction history of.
    fn read_event_condition(&mut self, body: &Node<'_>) -> Option<(ConditionV1, u8)> {
        let mut object = body.object(self.sink)?;
        let event = object.required("name", self.sink).and_then(|name| self.read_event_name(&name));
        let filters = object.required("where", self.sink);
        let pointer = object.pointer().to_owned();
        object.finish(self.sink);

        let event = event?;
        let first = self.event_filters.len();
        let addresses = self.read_filters(&filters?, event)?;

        if addresses == 0 {
            self.sink.push(
                Diagnostic::new(
                    Code::MissingKey,
                    &format!("{pointer}/where"),
                    "an event condition filters an address field",
                )
                .help("the checker finds the event through the transaction history of that address"),
            );
            return None;
        }

        let filters = self.range(first, self.event_filters.len(), "event filters")?;
        let condition = EventCondition { event, filters };

        Some((
            ConditionV1 { kind: ConditionKind::Event.into(), args: condition.to_args(), ..ConditionV1::default() },
            event,
        ))
    }

    /// Each filter, and how many of them name an address field.
    fn read_filters(&mut self, node: &Node<'_>, event: u8) -> Option<usize> {
        let mut object = node.object(self.sink)?;
        let paths: Vec<String> = node.value.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default();
        let mut addresses = Some(0usize);

        for path in paths {
            let Some(value) = object.field(&path) else { continue };
            let filter = self.read_filter(&path, &value, event);

            addresses = match (addresses, filter) {
                (Some(count), Some((filter, base))) => {
                    self.event_filters.push(filter);
                    Some(count.saturating_add(usize::from(base == BaseType::Address)))
                }
                _ => None,
            };
        }

        object.finish(self.sink);
        addresses
    }

    fn read_filter(&mut self, path: &str, node: &Node<'_>, event: u8) -> Option<(EventFilterV1, BaseType)> {
        let base = match self.events.get(usize::from(event))?.path_type(path) {
            Ok(base) => base,
            Err(reason) => {
                self.sink.push(Diagnostic::new(Code::UnknownReference, &node.pointer, reason));
                return None;
            }
        };
        let text = node.str(self.sink)?;
        let resolved = self.resolve_flow_reference(node, text)?;
        let given = resolved.shape.value_type;
        let fits = !given.array && (given.base == base || (base == BaseType::Address && is_address(given.base)));

        if !fits {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!(
                    "`{text}` is a `{}`, and the field `{path}` is a `{}`",
                    crate::value_type::name(given.base),
                    crate::value_type::name(base)
                ),
            ));
            return None;
        }

        Some((EventFilterV1 { path: self.pool.add(path.as_bytes()), value: resolved.value }, base))
    }

    /// `{ "account": "{inputs.vault}", "exists": true }`, where `exists` is the key's value.
    fn read_exists(&mut self, body: &Node<'_>) -> Option<ConditionV1> {
        let mut object = body.object(self.sink)?;
        let account = object.required("account", self.sink).and_then(|account| self.read_arg(&account, Want::Address));
        let exists = object.required("exists", self.sink).and_then(|exists| match exists.value.as_bool() {
            Some(exists) => Some(exists),
            None => {
                self.sink.push(Diagnostic::new(Code::WrongType, &exists.pointer, "expected `true` or `false`"));
                None
            }
        });
        object.finish(self.sink);

        let kind = if exists? { ConditionKind::Exists } else { ConditionKind::Absent };

        Some(ConditionV1 {
            kind: kind.into(),
            args: [account?, ValueRefV1::default(), ValueRefV1::default()],
            ..ConditionV1::default()
        })
    }

    /// `{ "owner": …, "mint": …, "min": … }`.
    fn read_balance(&mut self, body: &Node<'_>, kind: ConditionKind) -> Option<ConditionV1> {
        let mut object = body.object(self.sink)?;
        let args = [("owner", Want::Address), ("mint", Want::Mint), ("min", Want::Amount)]
            .map(|(key, want)| object.required(key, self.sink).and_then(|arg| self.read_arg(&arg, want)));
        object.finish(self.sink);

        let [owner, mint, min] = args;

        Some(ConditionV1 { kind: kind.into(), args: [owner?, mint?, min?], ..ConditionV1::default() })
    }

    /// `"{steps.<name>.plan.nullifiers}"`.
    fn read_spent(&mut self, body: &Node<'_>, steps: &[String]) -> Option<ConditionV1> {
        let text = body.str(self.sink)?;
        let step = text
            .strip_prefix(STEP_REFERENCE)
            .and_then(|rest| rest.strip_suffix(NULLIFIERS_END))
            .and_then(|name| steps.iter().position(|known| known == name))
            .and_then(|position| u8::try_from(position).ok());

        let Some(step) = step else {
            self.sink.push(
                Diagnostic::new(Code::UnknownReference, &body.pointer, format!("`{text}` names no step's nullifiers"))
                    .help(format!("name `{{steps.<name>.plan.nullifiers}}`, with a step of {}", list(steps))),
            );
            return None;
        };

        let index = StepValue { step, item: STEP_FACT_NULLIFIERS }.index()?;
        let fact = ValueRefV1 { source: ValueSource::StepFact.into(), index };

        Some(ConditionV1 {
            kind: ConditionKind::Spent.into(),
            args: [fact, ValueRefV1::default(), ValueRefV1::default()],
            ..ConditionV1::default()
        })
    }

    fn read_arg(&mut self, node: &Node<'_>, want: Want) -> Option<ValueRefV1> {
        let text = node.str(self.sink)?;
        let resolved = self.resolve_flow_reference(node, text)?;
        let base = resolved.shape.value_type.base;
        let fits = !resolved.shape.value_type.array
            && match want {
                Want::Address => is_address(base),
                Want::Mint => base == BaseType::Mint,
                Want::Amount => matches!(base, BaseType::U8 | BaseType::U16 | BaseType::U32 | BaseType::U64),
            };

        if !fits {
            self.sink.push(Diagnostic::new(
                Code::InvalidValue,
                &node.pointer,
                format!("`{text}` is a `{}`, which this argument cannot take", crate::value_type::name(base)),
            ));

            return None;
        }

        Some(resolved.value)
    }

    /// A reference to the flow's inputs or payers. A flow has no accounts and no builder.
    fn resolve_flow_reference(&mut self, node: &Node<'_>, text: &str) -> Option<crate::scope::Resolved> {
        let reference = match parse_value(text) {
            Ok(ValueText::Reference(reference)) => reference,
            Ok(ValueText::Literal(_)) => {
                self.sink.push(
                    Diagnostic::new(Code::InvalidValue, &node.pointer, "a flow value must be a reference")
                        .help("name one of the flow's inputs, such as `{inputs.amount}`"),
                );
                return None;
            }
            Err(reason) => {
                self.sink.push(Diagnostic::new(Code::BadTemplate, &node.pointer, reason));
                return None;
            }
        };
        let names = Names::new(self.schema, &[], Allowed { payers: true, accounts: false, builder: false });

        names.resolve(reference, &node.pointer, self.sink)
    }

    fn read_submitter(&mut self, node: &Node<'_>) -> Option<Submitter> {
        let text = node.str(self.sink)?;
        let found = SUBMITTERS.iter().find(|(name, _)| *name == text).map(|(_, submitter)| *submitter);

        if found.is_none() {
            let names: Vec<&str> = SUBMITTERS.iter().map(|(name, _)| *name).collect();
            self.sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, format!("`{text}` is not a submitter"))
                    .help(format!("the submitters are {}", list(&names))),
            );
        }

        found
    }
}

/// Where a condition is: a step's `ready` or `done`, at the step's position, or an outcome, with
/// the landed outputs that it gives.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ConditionPlace<'l> {
    Step(u8),
    Outcome { landed: &'l [String] },
}

/// A condition's index, and its event when it is an event condition.
struct ReadCondition {
    index: u8,
    event: Option<u8>,
}

/// A pinned implementation, as the step names it and as the catalog compiled it.
struct Pinned<'c> {
    reference: DocumentRefV1,
    compiled: &'c crate::CompiledImplementation,
}

/// The documents that a step or a recovery pins, in the order the flow reads them, so the compiled
/// flow can prove its guarantees from them.
pub(super) struct StepCompiled<'c> {
    pub(super) interface: &'c crate::interface::CompiledInterface,
    pub(super) implementation: &'c crate::CompiledImplementation,
}

#[derive(Default)]
struct StepIntent {
    interface: DocumentRefV1,
    implementation: DocumentRefV1,
    inputs: sdp_intents_spec::wire::RangeV1,
}

fn is_address(base: BaseType) -> bool {
    matches!(base, BaseType::Address | BaseType::Mint)
}
