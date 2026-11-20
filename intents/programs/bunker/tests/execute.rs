//! The bunker checks its rent policy and label book before any CPI. These refusals need no registry.

use std::num::TryFromIntError;

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{Address, Id};
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, Signer, VersionedMessage, VersionedTransaction};
use bunker::{InnerError, BUNKER_SEED, VAULT_SEED};
use sdp_intents_inner_intent::{REGISTRY, SLOT_HASHES};

const PROGRAM: &[u8] = include_bytes!("../../target/deploy/bunker.so");
const SOL: u64 = 1_000_000_000;

type Tested<T = ()> = Result<T, String>;

/// The labels of a check: none, or a book and no hints.
#[derive(Clone, Copy)]
enum Labels {
    None,
    Book(Address),
}

struct Bunker {
    svm: LiteSVM,
    relayer: Keypair,
    owner: Keypair,
}

impl Bunker {
    fn register_wallet(&mut self, vault: Address) -> Result<(), Option<u32>> {
        let lookup = Address::find_program_address(&[bunker::WALLET_LOOKUP_SEED, vault.as_ref()], &bunker::ID).0;
        let accounts = vec![
            AccountMeta::new(self.relayer.pubkey(), true),
            AccountMeta::new_readonly(self.pda(BUNKER_SEED), false),
            AccountMeta::new_readonly(vault, false),
            AccountMeta::new(lookup, false),
            AccountMeta::new_readonly(anchor_lang::programs::System::id(), false),
        ];

        self.send(Instruction { program_id: bunker::ID, accounts, data: discriminator("register_wallet").to_vec() })
    }

    fn open() -> Tested<Self> {
        let mut svm = LiteSVM::new();
        svm.add_program(bunker::ID, PROGRAM).map_err(debug)?;
        let relayer = Keypair::new();
        svm.airdrop(&relayer.pubkey(), 10 * SOL).map_err(debug)?;
        let mut bunker = Self { svm, relayer, owner: Keypair::new() };

        let accounts = vec![
            AccountMeta::new(bunker.relayer.pubkey(), true),
            AccountMeta::new(bunker.pda(BUNKER_SEED), false),
            AccountMeta::new_readonly(anchor_lang::programs::System::id(), false),
        ];
        let data = [&discriminator("open")[..], bunker.owner.pubkey().as_ref()].concat();
        bunker.send(Instruction { program_id: bunker::ID, accounts, data }).map_err(|code| format!("{code:?}"))?;

        Ok(bunker)
    }

    fn pda(&self, seed: &[u8]) -> Address {
        Address::find_program_address(&[seed, self.owner.pubkey().as_ref()], &bunker::ID).0
    }

    /// `execute` of a check whose rent payer is `rent_payer`, with a text that the owner signed.
    fn execute(&mut self, rent_payer: &Address, labels: Labels) -> Result<(), Option<u32>> {
        let check = check_data(labels).map_err(|_| None)?;
        let text = b"a text that the owner signed";
        let signature: [u8; 64] = self.owner.sign_message(text).into();
        let check_vec = vec_bytes(&check).map_err(|_| None)?;
        let text_vec = vec_bytes(text).map_err(|_| None)?;
        let data = [&discriminator("execute")[..], &check_vec, &0u64.to_le_bytes(), &signature, &text_vec].concat();
        let fixed = [
            AccountMeta::new(self.pda(BUNKER_SEED), false),
            AccountMeta::new_readonly(self.pda(VAULT_SEED), false),
            AccountMeta::new_readonly(REGISTRY, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
        ];
        let check_accounts = [self.relayer.pubkey(), *rent_payer]
            .into_iter()
            .chain((0..4).map(|_| Address::new_unique()))
            .map(|address| AccountMeta::new_readonly(address, false));
        let accounts = fixed.into_iter().chain(check_accounts).collect();

        self.send(Instruction { program_id: bunker::ID, accounts, data })
    }

    fn send(&mut self, instruction: Instruction) -> Result<(), Option<u32>> {
        let blockhash = self.svm.latest_blockhash();
        let message = Message::new_with_blockhash(&[instruction], Some(&self.relayer.pubkey()), &blockhash);
        let transaction =
            VersionedTransaction::try_new(VersionedMessage::Legacy(message), &[&self.relayer]).map_err(|_| None)?;
        let sent = self.svm.send_transaction(transaction);
        self.svm.expire_blockhash();

        sent.map(drop).map_err(|failed| custom_code(&format!("{:?}", failed.err)))
    }
}

#[test]
fn the_lookup_records_only_the_canonical_vault_owner() -> Tested {
    let mut bunker = Bunker::open()?;
    let wrong_vault = Address::new_unique();
    assert!(bunker.register_wallet(wrong_vault).is_err());
    let vault = bunker.pda(VAULT_SEED);
    bunker.register_wallet(vault).map_err(debug)?;
    let lookup = Address::find_program_address(&[bunker::WALLET_LOOKUP_SEED, vault.as_ref()], &bunker::ID).0;
    let account = bunker.svm.get_account(&lookup).ok_or("the lookup is absent")?;
    assert_eq!(account.owner, bunker::ID);
    assert_eq!(account.data.len(), 48);
    assert_eq!(account.data.get(8), Some(&1));
    assert_eq!(account.data.get(9..41), Some(bunker.owner.pubkey().as_ref()));
    assert_eq!(account.data.get(42..), Some([0; 6].as_slice()));
    assert!(bunker.register_wallet(vault).is_err());

    Ok(())
}

/// The data of `check_intent_digest`, with no instructions.
fn check_data(labels: Labels) -> Result<Vec<u8>, TryFromIntError> {
    let empty_vec = 0u32.to_le_bytes();
    let labels = match labels {
        Labels::None => vec![0],
        Labels::Book(book) => [&[1][..], &vec_bytes(book.as_ref())?].concat(),
    };
    let fixed: [&[u8]; 9] =
        [&empty_vec, &empty_vec, &empty_vec, &empty_vec, &[0; 8], &[0; 4], &u64::MAX.to_le_bytes(), &[0], &empty_vec];

    Ok([&discriminator("check_intent_digest")[..], &fixed.concat(), &empty_vec, &labels].concat())
}

#[test]
fn vault_rent_does_not_bypass_intent_validation() -> Tested {
    let mut bunker = Bunker::open()?;
    let vault = bunker.pda(VAULT_SEED);

    let refused = bunker.execute(&vault, Labels::None).err();
    assert_eq!(refused, Some(Some(u32::from(InnerError::BadData))));

    Ok(())
}

/// Another party's book could label a worthless mint `USDC` in the text that the owner signs.
#[test]
fn the_text_prints_no_other_book() -> Tested {
    let mut bunker = Bunker::open()?;
    let relayer = bunker.relayer.pubkey();
    let foreign = book(&relayer);

    let refused = bunker.execute(&relayer, Labels::Book(foreign)).err();
    assert_eq!(refused, Some(Some(u32::from(InnerError::WrongBook))));

    Ok(())
}

/// The vault's own book passes the policy, so the call goes on to the registry, which the test
/// does not load.
#[test]
fn the_text_may_print_the_vaults_book() -> Tested {
    let mut bunker = Bunker::open()?;
    let relayer = bunker.relayer.pubkey();
    let own = book(&bunker.pda(VAULT_SEED));

    let refused = bunker.execute(&relayer, Labels::Book(own)).err().ok_or("the call ran with no registry")?;
    assert_ne!(refused, Some(u32::from(InnerError::WrongBook)));
    assert_ne!(refused, Some(u32::from(InnerError::PdaPays)));

    Ok(())
}

/// The book of `owner`: the registry's list of the empty name.
fn book(owner: &Address) -> Address {
    let empty_name = anchor_lang::sha256(b"");
    let seeds: [&[u8]; 3] = [sdp_intents_spec::labels::LABELS_SEED, owner.as_ref(), &empty_name];

    Address::find_program_address(&seeds, &REGISTRY).0
}

fn discriminator(name: &str) -> [u8; 8] {
    let digest = anchor_lang::sha256(format!("global:{name}").as_bytes());
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

fn vec_bytes(bytes: &[u8]) -> Result<Vec<u8>, TryFromIntError> {
    let len = u32::try_from(bytes.len())?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}

fn custom_code(error: &str) -> Option<u32> {
    let (_, rest) = error.split_once("Custom(")?;
    let (code, _) = rest.split_once(')')?;

    code.parse().ok()
}

fn debug(error: impl std::fmt::Debug) -> String {
    format!("{error:?}")
}
