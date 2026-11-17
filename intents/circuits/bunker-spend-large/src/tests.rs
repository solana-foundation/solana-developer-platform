//! The large spend circuit: a text that needs eleven SHA-512 blocks.

use bunker_testing::{Note, Tree, Wallet, spend, text_commitment, text_words};

use crate::{TEXT_WORDS, bunker_spend_large};

fn text() -> String {
    let part = "send 1 of EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v to kd8NBSXPbjV736DSGJtVJ9o8wXNnogNWQdjqrQZvQfn";

    (0..11).map(|i| format!("{i}: {part}")).collect::<Vec<_>>().join(" || ")
}

fn proves(signed: &[u8]) -> bool {
    let alice = Wallet::new(7);
    let (padded, words) = text_words::<TEXT_WORDS>(&text());
    let spend =
        spend(&alice, &Tree::new(vec![alice.leaf()]), 0, &[Note::of(&alice, 100, 1)], &[], text_commitment(&padded));

    let bunker_testing::Spend { keys, notes, transfer, statement } = spend;
    bunker_spend_large(alice.public_key(), alice.sign(signed), words, keys, notes, transfer, statement).is_ok()
}

#[test]
fn accepts_a_long_text() {
    let (padded, _) = text_words::<TEXT_WORDS>(&text());
    assert!(padded.len() > 1_200);
    assert!(proves(&padded));
}

#[test]
fn refuses_a_signature_of_other_text() {
    let (mut padded, _) = text_words::<TEXT_WORDS>(&text());
    padded[1_100] = b'9';
    assert!(!proves(&padded));
}

/// Writes the prover's inputs for `xark prove`, the self-test vector of the exported verifier.
#[test]
#[ignore]
fn write_inputs() {
    use bunker_testing::json;
    use bunker_testing::{Note, Tree, Wallet, spend, text_commitment, text_words};

    let alice = Wallet::new(7);
    let (padded, words) = text_words::<TEXT_WORDS>(&inputs_text());
    let spend = spend(
        &alice,
        &Tree::new(vec![alice.leaf()]),
        0,
        &[Note::of(&alice, 100, 1)],
        &[Note::of(&alice, 60, 2)],
        text_commitment(&padded),
    );
    let inputs = format!(
        r#"{{"owner":{},"signature":{},"text":{},"keys":{},"notes":{},"transfer":{},"statement":{}}}"#,
        json::hex(&alice.public_key()),
        json::hex(&alice.sign(&padded)),
        json::words(&words),
        json::keys(&spend.keys),
        json::notes(&spend.notes),
        json::transfer(&spend.transfer),
        json::statement(&spend.statement),
    );
    std::fs::write("target/inputs.json", inputs).unwrap();
    std::fs::write("target/text.txt", &padded).unwrap();
}
fn inputs_text() -> String {
    text()
}
