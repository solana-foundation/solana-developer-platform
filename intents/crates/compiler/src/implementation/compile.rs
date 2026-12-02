use sdp_intents_spec::wire::{AccountV1, DocumentIdV1};
use serde_json::Value;

use crate::catalog::Catalog;
use crate::diagnostic::Report;
use crate::envelope::{check_stated_spec, parse_json, read_envelope, root};
use crate::reader::Sink;
use crate::resolve::read_implements;
use crate::scope::{Allowed, Names};
use crate::template::compile_template;

use super::{read_cluster, Build, CompiledImplementation, Later};
pub(crate) fn compile_implementation(text: &str, catalog: &Catalog) -> Result<CompiledImplementation, Report> {
    let value = parse_json(text)?;
    let mut sink = Sink::default();
    let compiled = compile(&value, catalog, &mut sink);

    sink.into_result(compiled)
}

fn compile(value: &Value, catalog: &Catalog, sink: &mut Sink) -> Option<CompiledImplementation> {
    let mut object = root(value, sink)?;
    let envelope = read_envelope(&mut object, "implementation", catalog, sink);

    let cluster = object.required("cluster", sink).and_then(|cluster| read_cluster(&cluster, sink));

    let implements = object.required("implements", sink).and_then(|node| read_implements(&node, catalog, sink))?;
    let mut build = Build::new(&implements.interface.schema, catalog, sink);

    if let Some(applies) = object.field("applies") {
        build.read_applies(&applies);
    }

    let message = object.required("message", build.sink).and_then(|message| {
        let names = Names::new(build.schema, &[], Allowed { payers: false, accounts: false, builder: false });

        compile_template(&message, &names, build.sink)
    });
    if let Some(events) = object.field("events") {
        build.read_events(&events);
    }

    let recipe = object.required("recipe", build.sink).and_then(|recipe| build.read_recipe(&recipe));
    build.resolve_event_programs();

    if let Some(landed) = object.field("landed") {
        build.read_landed(&landed);
    }

    build.read_post_conditions(&mut object);

    build.read_recipe_names(&mut object, recipe.as_ref());

    let pointer = object.pointer().to_owned();
    let spec_1_2 = !build.names.is_empty() || build.accounts.iter().any(AccountV1::stated_payer);

    if let Some(recipe) = recipe.as_ref() {
        let wanted = Later { spec_1_2, spec_1_3: build.lands(), spec_1_5: recipe.stable_build }.spec(recipe.kind);
        check_stated_spec(envelope.as_ref(), wanted, "implementation", &pointer, build.sink);
    }

    build.check_read(recipe.as_ref(), &pointer);

    if let (Some(recipe), Some(message)) = (recipe.as_ref(), message.as_ref()) {
        build.check_printed_inputs(recipe.kind, message, &implements.interface.bytes, &pointer);
    }

    build.check_invocations(recipe.as_ref(), &pointer);

    object.finish(build.sink);
    build.check_limits(&pointer);

    let envelope = envelope?;
    let message = message?;
    let recipe = recipe?;
    let cluster = cluster?;

    if !build.sink.is_empty() {
        return None;
    }

    let bytes = build.write(&envelope, &implements, &message, recipe, cluster)?;

    Some(CompiledImplementation {
        id: envelope.id,
        version: envelope.version,
        document_id: envelope.document_id,
        implements: DocumentIdV1 { version: implements.lowest, ..implements.interface.document_id },
        bytes,
    })
}
