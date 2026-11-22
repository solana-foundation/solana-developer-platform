use sdp_intents_spec::{AddressSource, Encoding, Implementation, RecipeKind, Segment, ValueRef, ValueSource};

use super::compile_implementation;
use crate::diagnostic::Code;
use crate::test_support::{catalog, edit, publishers, SPL_TOKEN_TRANSFER, SYSTEM_TRANSFER, TOKEN_2022_TRANSFER};

#[test]
fn a_name_is_a_derived_address_with_a_label_of_inputs() {
    let named = |names: &str| {
        let text = edit(SYSTEM_TRANSFER, r#""spec": "sdp-intents@1.0""#, r#""spec": "sdp-intents@1.2""#);
        let text = format!("{}, \"names\": {names} }}", text.trim_end().trim_end_matches('}'));

        compile_implementation(&text, &catalog())
    };

    let compiled = named(r#"[{ "address": "{accounts.to}", "label": "the recipient {inputs.to}" }]"#).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();
    let [name] = implementation.names().unwrap() else { panic!("one name") };

    assert_eq!(implementation.text(name.label).unwrap(), b"the recipient {i1}");
    assert_eq!(name.address(), Ok(AddressSource::Value(ValueRef { source: ValueSource::Account, index: 1 })));

    let literal = named(r#"[{ "address": "11111111111111111111111111111111", "label": "system" }]"#);
    assert!(literal.unwrap_err().codes().contains(&Code::InvalidValue));

    let account = named(r#"[{ "address": "{accounts.to}", "label": "{accounts.to}" }]"#);
    assert!(account.is_err());
}

/// Each instruction in the JSON is one instruction of the document, or the compile fails.
/// Before the writer failed on a count that did not fit, an instruction past 255 instruction
/// accounts was dropped, and so was every instruction after it.
#[test]
fn an_instruction_that_does_not_fit_fails_the_compile() {
    let instruction = r#"{
            "program": "11111111111111111111111111111111",
            "accounts": ["from", "to"],
            "data": [{ "value": "02000000", "encoding": "hex" }, { "value": "{inputs.amount}", "encoding": "u64le" }]
          }"#;
    let wide = instruction.replace(r#"["from", "to"]"#, &format!("[{}]", vec![r#""from""#; 256].join(", ")));
    let instructions = [instruction, &wide, instruction, instruction].join(", ");
    let text = SYSTEM_TRANSFER.replacen(
        &SYSTEM_TRANSFER
            [SYSTEM_TRANSFER.find(r#""instructions": ["#).unwrap()..SYSTEM_TRANSFER.find("]\n  },").unwrap()],
        &format!(r#""instructions": [{instructions}"#),
        1,
    );

    let report = compile_implementation(&text, &catalog()).unwrap_err();

    assert!(report.codes().iter().all(|code| *code == Code::LimitExceeded), "{:?}", report.codes());
    assert!(!report.codes().is_empty());
}

/// A writable account that an input names can receive value, so the signer reads the input in
/// the message, an `applies` pin, or a postcondition. Before, a recipe could send value to an
/// address that no text showed.
#[test]
fn a_writable_input_that_no_text_shows_is_refused() {
    let silent = edit(SYSTEM_TRANSFER, "SOL from {inputs.from} to {inputs.to}", "SOL from {inputs.from}");
    let no_guarantee = |text: &str| {
        let start = text.find(r#""postConditions""#).unwrap();

        format!("{}}}", text[..start].trim_end().trim_end_matches(','))
    };

    assert!(compile_implementation(&silent, &catalog()).is_ok());
    assert!(compile_implementation(&no_guarantee(SYSTEM_TRANSFER), &catalog()).is_ok());
    assert_eq!(
        compile_implementation(&no_guarantee(&silent), &catalog()).unwrap_err().codes(),
        [Code::UnprintedWritableInput]
    );
}

#[test]
fn compiles_the_system_transfer() {
    let compiled = compile_implementation(SYSTEM_TRANSFER, &catalog()).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();
    let instruction = implementation.instructions().unwrap().first().unwrap();

    assert_eq!(implementation.recipe(), Ok(RecipeKind::Static));
    assert_eq!(implementation.applies().unwrap().len(), 2);
    assert_eq!(implementation.accounts().unwrap().len(), 3);
    assert_eq!(implementation.instruction_accounts(instruction).unwrap(), &[0, 1]);
    assert_eq!(implementation.message().unwrap().as_bytes(), b"transfer {i3} SOL from {i0} to {i1}");
}

/// A remote transfer with a pinned account, which the interface has no output to bind.
const REMOTE_TRANSFER: &str = r#"{
      "spec": "sdp-intents@1.0", "kind": "implementation", "id": "solana.org/remote-transfer", "version": "1.0.0",
      "cluster": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "implements": "solana.org/token.transfer@^1",
      "message": "transfer {inputs.amount} of {inputs.mint}",
      "recipe": { "kind": "remote", "url": "https://example.invalid", "returns": "instructions",
                  "accounts": [{ "name": "wallet", "address": "11111111111111111111111111111112" }] },
      "postConditions": [{ "invokesOnly": ["11111111111111111111111111111111"], "message": "only System instructions run" }]
    }"#;

#[test]
fn compiles_a_remote_recipe_with_pinned_accounts() {
    let compiled = compile_implementation(REMOTE_TRANSFER, &catalog()).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();

    assert_eq!(implementation.recipe(), Ok(RecipeKind::Remote));
    assert_eq!(implementation.url().unwrap(), b"https://example.invalid");
    assert_eq!(implementation.accounts().unwrap().len(), 1);
}

#[test]
fn a_remote_recipe_states_invokes_only_and_what_it_returns() {
    let no_invokes_only = REMOTE_TRANSFER.replace(
        r#""invokesOnly": ["11111111111111111111111111111111"]"#,
        r#""outflow": { "from": "{inputs.from}", "mint": "{inputs.mint}", "max": "{inputs.amount}" }"#,
    );

    let unknown_returns = REMOTE_TRANSFER.replace(r#""returns": "instructions""#, r#""returns": "quotes""#);
    let codes = |text: &str| compile_implementation(text, &catalog()).err().map(|report| report.codes());

    assert_eq!(codes(&no_invokes_only), Some(vec![Code::MissingKey]));
    assert_eq!(codes(&unknown_returns), Some(vec![Code::InvalidValue]));
    assert_eq!(
        compile_implementation(
            &REMOTE_TRANSFER.replace(r#""returns": "instructions""#, r#""returns": "transaction""#),
            &catalog()
        )
        .map(|compiled| Implementation::parse(&compiled.bytes).and_then(|implementation| implementation.recipe()).ok()),
        Ok(Some(RecipeKind::RemoteTransaction))
    );
}

#[test]
fn compiles_the_spl_token_transfer() {
    let compiled = compile_implementation(SPL_TOKEN_TRANSFER, &catalog()).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();
    let instructions = implementation.instructions().unwrap();
    let transfer_data = implementation.instruction_segments(instructions.get(1).unwrap()).unwrap();

    assert_eq!(instructions.len(), 2);
    assert!(matches!(implementation.accounts().unwrap().get(6).unwrap().address(), Ok(AddressSource::Ata { .. })));
    assert_eq!(
        transfer_data.get(2).unwrap().decode(),
        Ok(Segment::AccountBytes { account: 3, owner: 0, offset: 44, length: 1 })
    );
}

#[test]
fn compiles_the_token_2022_builder_call() {
    let compiled = compile_implementation(TOKEN_2022_TRANSFER, &catalog()).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();
    let call = implementation.instructions().unwrap().first().unwrap();

    assert_eq!(implementation.recipe(), Ok(RecipeKind::Program));
    assert_eq!(implementation.instruction_accounts(call).unwrap(), &[0, 1, 2, 3, 4]);
    assert_eq!(implementation.instruction_segments(call).unwrap().len(), 4);
    assert_eq!(implementation.post_conditions().unwrap().len(), 1);
}

/// A builder call can pass the builder's bumps, in borsh. No other place can name them.
#[test]
fn only_a_builder_call_names_the_bumps() {
    let compiled = compile_implementation(TOKEN_2022_TRANSFER, &catalog()).unwrap();
    let implementation = Implementation::parse(&compiled.bytes).unwrap();
    let call = implementation.instructions().unwrap().first().unwrap();
    let last = implementation.instruction_segments(call).unwrap().last().unwrap().decode().unwrap();
    let static_bumps = edit(
        SYSTEM_TRANSFER,
        r#"{ "value": "{inputs.amount}", "encoding": "u64le" }"#,
        r#"{ "value": "{inputs.amount}", "encoding": "u64le" }, { "value": "{builder.bumps}", "encoding": "borsh" }"#,
    );

    assert_eq!(
        last,
        Segment::Reference { value: ValueRef { source: ValueSource::Bumps, index: 0 }, encoding: Encoding::Borsh }
    );

    assert_eq!(compile_implementation(&static_bumps, &catalog()).unwrap_err().codes(), [Code::ReferenceNotAllowed]);
}

#[test]
fn names_the_input_that_a_typo_meant() {
    let text = edit(SYSTEM_TRANSFER, r#""{inputs.amount}", "encoding""#, r#""{inputs.amout}", "encoding""#);
    let report = compile_implementation(&text, &catalog()).unwrap_err();
    let rendered = report.render("system-transfer/1.0.0.json", &text);

    assert_eq!(report.codes(), [Code::UnknownReference]);
    assert!(rendered.contains("--> system-transfer/1.0.0.json:25:22"), "{rendered}");
    assert!(rendered.contains("did you mean `{inputs.amount}`?"), "{rendered}");
}

#[test]
fn names_the_encoding_that_fits() {
    let text = edit(SYSTEM_TRANSFER, r#""encoding": "u64le""#, r#""encoding": "u32le""#);
    let report = compile_implementation(&text, &catalog()).unwrap_err();
    let diagnostic = report.diagnostics.first().unwrap();

    assert_eq!(diagnostic.code, Code::EncodingMismatch);
    assert_eq!(diagnostic.pointer, "/recipe/instructions/0/data/1/encoding");
    assert_eq!(diagnostic.help.as_deref(), Some("use `u64le`"));
}

#[test]
fn a_builder_account_is_readonly_and_never_a_payer() {
    let writable = edit(
        TOKEN_2022_TRANSFER,
        r#"{ "name": "mint", "address": "{inputs.mint}" }"#,
        r#"{ "name": "mint", "address": "{inputs.mint}", "writable": true }"#,
    );

    let payer = edit(TOKEN_2022_TRANSFER, r#""address": "{inputs.to}""#, r#""address": "{payers.rent}""#);

    assert_eq!(compile_implementation(&writable, &catalog()).unwrap_err().codes(), [Code::BuilderAccountWritable]);
    assert_eq!(compile_implementation(&payer, &catalog()).unwrap_err().codes(), [Code::BuilderAccountPayer]);
}

#[test]
fn only_one_builder_account_pays_for_the_stated_intent() {
    let spec_1_2 = |text: &str| edit(text, r#""spec": "sdp-intents@1.0""#, r#""spec": "sdp-intents@1.2""#);
    let account = r#"{ "name": "mint", "address": "{inputs.mint}" }"#;
    let payer = r#"{ "name": "mint", "address": "{inputs.mint}", "statedPayer": true }"#;
    let one = edit(TOKEN_2022_TRANSFER, account, payer);
    let two = edit(&one, r#""address": "{inputs.to}""#, r#""address": "{inputs.to}", "statedPayer": true"#);
    let static_payer = edit(SYSTEM_TRANSFER, r#""writable": true, "signer": true"#, r#""statedPayer": true"#);

    assert!(compile_implementation(&spec_1_2(&one), &catalog()).is_ok());
    assert_eq!(compile_implementation(&one, &catalog()).unwrap_err().codes(), [Code::InvalidValue]);
    assert_eq!(compile_implementation(&spec_1_2(&two), &catalog()).unwrap_err().codes(), [Code::StatedPayer]);
    assert_eq!(compile_implementation(&spec_1_2(&static_payer), &catalog()).unwrap_err().codes(), [Code::StatedPayer]);
}

#[test]
fn reports_every_finding_in_one_pass() {
    let text = edit(
        SPL_TOKEN_TRANSFER,
        r#""accounts": ["source", "mint", "destination", "from"]"#,
        r#""accounts": ["sorce", "mint", "destination", "from"]"#,
    );

    let text = edit(&text, r#""message": "transfer"#, r#""mesage": "transfer"#);
    let report = compile_implementation(&text, &catalog()).unwrap_err();

    assert!(report.codes().contains(&Code::UnknownReference));
    assert!(report.codes().contains(&Code::UnknownKey));
    assert!(report.codes().contains(&Code::MissingKey));
}

#[test]
fn names_the_interfaces_that_exist() {
    let text = edit(SYSTEM_TRANSFER, "solana.org/token.transfer@^1", "solana.org/token.send@^1");
    let report = compile_implementation(&text, &catalog()).unwrap_err();

    assert_eq!(report.codes(), [Code::UnknownInterface]);
    assert_eq!(
        report.diagnostics.first().unwrap().help.as_deref(),
        Some("the defined interfaces are `solana.org/token.transfer`")
    );
}

#[test]
fn an_interface_that_failed_is_not_unknown() {
    let mut catalog = publishers();
    catalog.add_failed_interface("solana.org/token.transfer");

    let report = compile_implementation(SYSTEM_TRANSFER, &catalog).unwrap_err();

    assert_eq!(report.codes(), [Code::InterfaceFailed]);
}

#[test]
fn a_syntax_error_keeps_its_line() {
    let text = edit(SYSTEM_TRANSFER, r#""version": "1.0.0","#, r#""version": "1.0.0""#);
    let report = compile_implementation(&text, &catalog()).unwrap_err();

    assert_eq!(report.syntax.as_ref().map(|syntax| syntax.line), Some(6));
}
