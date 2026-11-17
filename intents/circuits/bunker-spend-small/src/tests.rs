//! The spend circuit against the pool SDK's own hashes: an entry, a shield with no input, and each
//! way that a page could take or lock the owner's notes.

use bunker_testing::{
    Note, Spend, Tree, USDC, Wallet, field, no_transfer, spend, spend_naming, text_commitment, text_words, transfer,
    transfer_texts,
};

use crate::{TEXT_WORDS, bunker_spend_small};

const TEXT: &str = "deposit 100 of EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v from 7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t into Kamino vault HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E for at least 99.99 of 7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS || solana.org/kamino-deposit@1.0.0 | checked onchain: instructions and guarantees || bunker private on mainnet | expires 2026-11-17T12:00:00Z";

fn alice() -> Wallet {
    Wallet::new(7)
}

fn bob() -> Wallet {
    Wallet::new(8)
}

fn registered() -> Tree {
    Tree::new(vec![bob().leaf(), alice().leaf()])
}

/// Alice's proof of `spend`, with her signature of `signed`.
fn proves(signed: &[u8], spend: Spend) -> bool {
    let (_, words) = text_words::<TEXT_WORDS>(TEXT);

    let Spend { keys, notes, transfer, statement } = spend;
    bunker_spend_small(alice().public_key(), alice().sign(signed), words, keys, notes, transfer, statement).is_ok()
}

fn text() -> Vec<u8> {
    text_words::<TEXT_WORDS>(TEXT).0
}

fn alices_spend(tree: &Tree, inputs: &[Note], outputs: &[Note]) -> Spend {
    spend(&alice(), tree, 1, inputs, outputs, text_commitment(&text()))
}

#[test]
fn accepts_a_spend_of_the_owners_notes() {
    let spend = alices_spend(&registered(), &[Note::of(&alice(), 100, 1)], &[Note::of(&alice(), 60, 2)]);
    assert!(proves(&text(), spend));
}

#[test]
fn accepts_a_shield_with_no_input() {
    let spend = alices_spend(&registered(), &[], &[Note::of(&alice(), 100, 3)]);
    assert!(proves(&text(), spend));
}

#[test]
fn refuses_a_signature_of_other_text() {
    let mut other = text();
    other[8] = b'9';
    let spend = alices_spend(&registered(), &[Note::of(&alice(), 100, 1)], &[]);
    assert!(!proves(&other, spend));
}

#[test]
fn refuses_an_owner_who_is_not_registered() {
    let spend = alices_spend(&Tree::new(vec![bob().leaf(), bob().leaf()]), &[Note::of(&alice(), 100, 1)], &[]);
    assert!(!proves(&text(), spend));
}

#[test]
fn refuses_a_note_of_another_owner() {
    let spend = alices_spend(&registered(), &[Note::of(&bob(), 100, 1)], &[]);
    assert!(!proves(&text(), spend));
}

#[test]
fn refuses_an_output_under_another_nullifier_key() {
    let locked = Note { nullifier_pk: bob().nullifier_pk(), ..Note::of(&alice(), 60, 2) };
    let spend = alices_spend(&registered(), &[Note::of(&alice(), 100, 1)], &[locked]);
    assert!(!proves(&text(), spend));
}

#[test]
fn refuses_another_recovery_record() {
    let mut spend = alices_spend(&registered(), &[Note::of(&alice(), 100, 1)], &[Note::of(&alice(), 60, 2)]);
    spend.statement.recovery_hash = field([1; 32]);
    assert!(!proves(&text(), spend));
}

const REST: &str =
    "kd8NBSXPbjV736DSGJtVJ9o8wXNnogNWQdjqrQZvQfn privately || bunker private on mainnet | expires 2026-11-17T12:00:00Z";
const OTHER_MINT: [u8; 32] = [4; 32];

fn carol() -> Wallet {
    Wallet::new(9)
}

/// Alice's proof of a transfer of 40 to Bob, with her signature of a text that names `named` base
/// units of `mint`. `name` makes the spend from the inputs, the outputs, and the commitment of the
/// masked text.
fn transfers(named: u64, mint: &[u8; 32], name: impl FnOnce(&[Note], &[Note], [u8; 32]) -> Spend) -> bool {
    let (signed, public) = transfer_texts(named, mint, REST);
    let (signed, words) = text_words::<TEXT_WORDS>(&signed);
    let (public, _) = text_words::<TEXT_WORDS>(&public);
    let outputs = [Note::to(&bob(), 40, 2), Note::of(&alice(), 60, 3)];
    let Spend { keys, notes, transfer, statement } =
        name(&[Note::of(&alice(), 100, 1)], &outputs, text_commitment(&public));

    bunker_spend_small(alice().public_key(), alice().sign(&signed), words, keys, notes, transfer, statement).is_ok()
}

fn named_by(
    recipient_owner_hash: [u8; 32],
    amount: u64,
    mint: [u8; 32],
) -> impl FnOnce(&[Note], &[Note], [u8; 32]) -> Spend {
    move |inputs, outputs, commitment| {
        let values = transfer(amount, &mint);
        spend_naming(&alice(), &registered(), 1, inputs, outputs, commitment, recipient_owner_hash, values)
    }
}

#[test]
fn accepts_a_transfer_that_the_text_names() {
    assert!(transfers(40, &USDC, |inputs, outputs, commitment| spend(
        &alice(),
        &registered(),
        1,
        inputs,
        outputs,
        commitment
    )));
}

#[test]
fn refuses_a_text_that_names_another_amount() {
    assert!(!transfers(41, &USDC, named_by(Note::to(&bob(), 0, 0).owner_hash(), 41, USDC)));
}

#[test]
fn refuses_a_text_that_names_another_mint() {
    assert!(!transfers(40, &OTHER_MINT, named_by(Note::to(&bob(), 0, 0).owner_hash(), 40, OTHER_MINT)));
}

#[test]
fn refuses_a_transfer_to_an_owner_that_the_statement_does_not_name() {
    assert!(!transfers(40, &USDC, named_by(Note::to(&carol(), 0, 0).owner_hash(), 40, USDC)));
}

#[test]
fn refuses_a_note_of_another_owner_when_no_transfer_is_named() {
    let outputs = [Note::to(&bob(), 40, 2), Note::of(&alice(), 60, 3)];
    let spend = spend_naming(
        &alice(),
        &registered(),
        1,
        &[Note::of(&alice(), 100, 1)],
        &outputs,
        text_commitment(&text()),
        [0; 32],
        no_transfer(),
    );
    assert!(!proves(&text(), spend));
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
    TEXT.to_owned()
}
