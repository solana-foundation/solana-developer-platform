//! The rules that the ring program states for its inner intents, in LiteSVM: the buffer pays no fee
//! and no rent, and a private spend's text prints no labels. Each call fails before any CPI, so the
//! tests load neither the pool nor the registry.

mod common;

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::Address;
use anchor_v2_testing::{Keypair, Signer};
use common::{discriminator, pda, vec_bytes, Refused, TestRing, Tested};
use private_earn::{execute_hash, BUFFER_SEED, RING_AUTH_SEED};
use sdp_intents_inner_intent::{InnerError, REGISTRY};

const PROGRAM: &[u8] = include_bytes!("../../target/deploy/private_earn.so");

/// The data of a registry check named `name`, with no instructions, and labels from `book` with no
/// hints.
fn check_data(name: &str, book: Option<[u8; 32]>) -> Tested<Vec<u8>> {
    let empty_vec = 0u32.to_le_bytes();
    let rent_cap = [0; 8];
    let layout_counts = [0; 4];
    let expires_at = u64::MAX.to_le_bytes();
    let chain_len = [0];
    let labels = match book {
        None => vec![0],
        Some(book) => [&[1][..], &vec_bytes(&book)?].concat(),
    };

    Ok([
        &discriminator(name)[..],
        &empty_vec,
        &empty_vec,
        &empty_vec,
        &empty_vec,
        &rent_cap,
        &layout_counts,
        &expires_at,
        &chain_len,
        &empty_vec,
        &empty_vec,
        &labels,
    ]
    .concat())
}

/// A spend with no legs, no outputs, and no messages, whose `ring_data_hash` is `call_hash`.
fn spend(call_hash: &[u8; 32]) -> Vec<u8> {
    let expiry = u64::MAX.to_le_bytes();
    let keys_and_salt = [0; 33 + 16];
    let no_legs_or_data_hash = [0, 0];
    let ring_data_hash = [&[1][..], call_hash].concat();
    let no_outputs_or_messages = [0, 0];
    let private_tx_hash = [0; 32];

    [&expiry[..], &keys_and_salt, &no_legs_or_data_hash, &ring_data_hash, &no_outputs_or_messages, &private_tx_hash]
        .concat()
}

/// The check's six fixed accounts, with `rent_payer` second.
fn inner_accounts(fee_payer: &Keypair, rent_payer: &Address) -> Vec<AccountMeta> {
    let fixed =
        [*rent_payer, Address::new_unique(), Address::new_unique(), Address::new_unique(), Address::new_unique()];

    [AccountMeta::new(fee_payer.pubkey(), true)]
        .into_iter()
        .chain(fixed.map(|address| AccountMeta::new(address, false)))
        .collect()
}

/// `execute` with no pool accounts, whose spend names the call.
fn execute(check: &[u8], inner: Vec<AccountMeta>) -> Tested<Instruction> {
    let declared = [pda(BUFFER_SEED), pda(RING_AUTH_SEED), REGISTRY];
    let inner_addresses: Vec<&Address> = inner.iter().map(|meta| &meta.pubkey).collect();
    let declared_addresses: Vec<&Address> = declared.iter().collect();
    let call_hash = execute_hash(0, check, &declared_addresses, &inner_addresses);
    let data = [&discriminator("execute")[..], &[0], &vec_bytes(&spend(&call_hash))?, &vec_bytes(check)?].concat();
    let accounts = declared.map(|address| AccountMeta::new_readonly(address, false)).into_iter().chain(inner).collect();
    Ok(Instruction { program_id: private_earn::ID, accounts, data })
}

fn refused(sent: Result<u64, Refused>) -> Tested<Refused> {
    sent.err().ok_or_else(|| "the program took the call".to_owned())
}

/// Public `execute` runs any approved intent as the buffer. With the buffer as the check's rent
/// payer, the intent could spend the buffer's lamports on rent that the caller chooses.
#[test]
fn execute_refuses_the_buffer_as_rent_payer() -> Tested {
    let mut ring = TestRing::new(PROGRAM)?;
    let fee_payer = ring.funded()?;
    let check = check_data("check_intent", None)?;
    let inner = inner_accounts(&fee_payer, &pda(BUFFER_SEED));

    let failed = refused(ring.send_signed(execute(&check, inner)?, &[&fee_payer]))?;
    assert!(failed.is_inner(InnerError::PdaPays), "{failed:?}");

    Ok(())
}

#[cfg(feature = "private")]
mod private {
    use super::*;
    use anchor_lang::Discriminator;
    use private_earn::{RegistrationV1, OWNER_SEED, REGISTRATION_SEED};
    use sdp_intents_inner_intent::SLOT_HASHES;
    use solana_account::Account;

    const PROGRAM: &[u8] = include_bytes!("../../target/deploy/private/private_earn.so");
    const RECENT_SLOT: u64 = 5;

    /// `execute_private` with no pool accounts, whose spend names the call, and a registration
    /// that keeps a stand-in root.
    fn execute_private(ring: &mut TestRing, check: &[u8], inner: Vec<AccountMeta>) -> Tested<Instruction> {
        let declared = [pda(BUFFER_SEED), pda(RING_AUTH_SEED), REGISTRY, pda(OWNER_SEED)];
        let registration = Address::find_program_address(&[REGISTRATION_SEED, &[3; 32]], &private_earn::ID).0;
        let data = [RegistrationV1::DISCRIMINATOR, &[3; 32][..], &[4; 32][..]].concat();
        let account = Account { lamports: common::SOL, data, owner: private_earn::ID, ..Account::default() };
        ring.svm.set_account(registration, account).map_err(common::debug)?;
        ring.set_recent_slot(RECENT_SLOT)?;

        let inner_addresses: Vec<&Address> = inner.iter().map(|meta| &meta.pubkey).collect();
        let declared_addresses: Vec<&Address> = declared.iter().collect();
        let call_hash = execute_hash(0, check, &declared_addresses, &inner_addresses);
        let private = [0; 256 + 32 + 32 * sdp_intents_bunker_proof::RECOVERY_FIELDS];
        let data = [
            &discriminator("execute_private")[..],
            &[0],
            &vec_bytes(&spend(&call_hash))?,
            &vec_bytes(check)?,
            &vec_bytes(&private)?,
            &RECENT_SLOT.to_le_bytes(),
        ]
        .concat();
        let fixed = declared.into_iter().chain([registration, SLOT_HASHES]);
        let accounts = fixed.map(|address| AccountMeta::new_readonly(address, false)).chain(inner).collect();

        Ok(Instruction { program_id: private_earn::ID, accounts, data })
    }

    /// Anyone can write a book that labels their own address `Kamino USDC vault`, and anyone can
    /// write the buffer's book through `execute`. So a private text prints no labels.
    #[test]
    fn execute_private_refuses_any_book() -> Tested {
        let mut ring = TestRing::new(PROGRAM)?;
        let fee_payer = ring.funded()?;
        let check = check_data("check_intent_message", Some([8; 32]))?;
        let inner = inner_accounts(&fee_payer, &fee_payer.pubkey());

        let instruction = execute_private(&mut ring, &check, inner)?;
        let failed = refused(ring.send_signed(instruction, &[&fee_payer]))?;
        assert!(failed.is_inner(InnerError::WrongBook), "{failed:?}");

        Ok(())
    }

    #[test]
    fn execute_private_refuses_the_buffer_as_rent_payer() -> Tested {
        let mut ring = TestRing::new(PROGRAM)?;
        let fee_payer = ring.funded()?;
        let check = check_data("check_intent_message", None)?;
        let inner = inner_accounts(&fee_payer, &pda(BUFFER_SEED));

        let instruction = execute_private(&mut ring, &check, inner)?;
        let failed = refused(ring.send_signed(instruction, &[&fee_payer]))?;
        assert!(failed.is_inner(InnerError::PdaPays), "{failed:?}");

        Ok(())
    }
}
