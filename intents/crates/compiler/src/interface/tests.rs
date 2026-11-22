use super::*;
use crate::diagnostic::Code;
use crate::test_support::{edit, publishers, TOKEN_TRANSFER};
use sdp_intents_spec::Interface;
#[test]
fn compiles_token_transfer() {
    let compiled = compile_interface(TOKEN_TRANSFER, &publishers()).unwrap();
    let interface = Interface::parse(&compiled.bytes).unwrap();

    assert_eq!(interface.name().unwrap(), b"token.transfer");
    assert_eq!(interface.display().unwrap().as_bytes(), b"Send {i3} {i2} to {i1}");
    assert_eq!(interface.inputs().unwrap().len(), 5);
    assert_eq!(interface.post_conditions().unwrap().len(), 2);
    assert_eq!(
        compiled.schema.inputs.iter().map(|input| input.name.as_str()).collect::<Vec<_>>(),
        ["from", "to", "mint", "amount", "memo"]
    );
}

#[test]
fn suggests_a_value_type_for_a_typo() {
    let text = edit(TOKEN_TRANSFER, r#""type": "mint""#, r#""type": "mnit""#);
    let report = compile_interface(&text, &publishers()).unwrap_err();

    assert_eq!(report.codes(), [Code::InvalidValue]);
    assert!(report.render("token.transfer/1.0.0.json", &text).contains("did you mean `mint`?"));
}

#[test]
fn an_amount_display_must_name_a_mint() {
    let text = edit(TOKEN_TRANSFER, r#""mint": "{inputs.mint}" } }"#, r#""mint": "{inputs.to}" } }"#);
    let report = compile_interface(&text, &publishers()).unwrap_err();

    assert_eq!(report.diagnostics.first().unwrap().pointer, "/inputs/3/display/amount/mint");
}

#[test]
fn an_interface_cannot_state_invokes_only() {
    let text = edit(TOKEN_TRANSFER, r#"{ "noOtherOutflows": { "from": "{inputs.from}" },"#, r#"{ "invokesOnly": [],"#);
    let report = compile_interface(&text, &publishers()).unwrap_err();

    assert_eq!(report.codes(), [Code::InvalidValue]);
}
