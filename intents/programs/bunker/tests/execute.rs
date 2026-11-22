//! Wallet settings require the owner's signature and consume the current nonce.

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{Address, Id};
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, Signer, VersionedMessage, VersionedTransaction};
use bunker::{BUNKER_SEED, VAULT_SEED};

const PROGRAM: &[u8] = include_bytes!("../../target/deploy/bunker.so");
const SOL: u64 = 1_000_000_000;

type Tested<T = ()> = Result<T, String>;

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

fn discriminator(name: &str) -> [u8; 8] {
    let digest = anchor_lang::sha256(format!("global:{name}").as_bytes());
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

fn custom_code(error: &str) -> Option<u32> {
    let (_, rest) = error.split_once("Custom(")?;
    let (code, _) = rest.split_once(')')?;

    code.parse().ok()
}

fn debug(error: impl std::fmt::Debug) -> String {
    format!("{error:?}")
}

impl Bunker {
    fn configuration(&self, maximum: u32, signer: &Keypair) -> Tested<Instruction> {
        use anchor_lang::InstructionData;
        use sdp_intents_bunker_text::{bunker_settings_text, MessageAge, MessageWindow};
        let clock = self.svm.get_sysvar::<solana_clock::Clock>();
        let now = u64::try_from(clock.unix_timestamp).map_err(debug)?;
        let account = self.svm.get_account(&self.pda(BUNKER_SEED)).ok_or("no bunker")?;
        let nonce =
            u64::from_le_bytes(*account.data.get(40..48).and_then(|bytes| bytes.first_chunk::<8>()).ok_or("no nonce")?);
        let window = MessageWindow::new(now, now.checked_add(60).ok_or("time overflow")?, now, MessageAge::DEFAULT)
            .map_err(debug)?;
        let vault = self.pda(VAULT_SEED);
        let text = bunker_settings_text(
            &sdp_intents_spec::Address(vault.to_bytes()),
            "mainnet",
            nonce,
            MessageAge::try_from(maximum).map_err(debug)?,
            window,
        );
        let signature = signer.sign_message(text.as_bytes()).into();
        let args = bunker::ConfigureArgs {
            max_message_age_seconds: maximum,
            issued_at: now,
            expires_at: window.expires_at(),
            signature,
        };
        let lookup = Address::find_program_address(&[bunker::WALLET_LOOKUP_SEED, vault.as_ref()], &bunker::ID).0;

        Ok(Instruction {
            program_id: bunker::ID,
            data: bunker::instruction::Configure { args }.data(),
            accounts: vec![
                AccountMeta::new(self.pda(BUNKER_SEED), false),
                AccountMeta::new_readonly(vault, false),
                AccountMeta::new(lookup, false),
            ],
        })
    }
}

#[test]
fn only_the_owner_can_change_the_lifetime() -> Tested {
    let mut bunker = Bunker::open()?;
    bunker.register_wallet(bunker.pda(VAULT_SEED)).map_err(debug)?;
    let instruction = bunker.configuration(86400, &Keypair::new())?;
    assert_eq!(bunker.send(instruction), Err(Some(6002)));

    Ok(())
}

#[test]
fn the_signature_binds_the_new_lifetime() -> Tested {
    let mut bunker = Bunker::open()?;
    bunker.register_wallet(bunker.pda(VAULT_SEED)).map_err(debug)?;
    let mut instruction = bunker.configuration(86400, &bunker.owner)?;
    instruction.data.get_mut(8..12).ok_or("no lifetime")?.copy_from_slice(&300u32.to_le_bytes());
    assert_eq!(bunker.send(instruction), Err(Some(6002)));

    Ok(())
}

#[test]
fn a_configuration_updates_the_policy_and_cannot_replay() -> Tested {
    let mut bunker = Bunker::open()?;
    bunker.register_wallet(bunker.pda(VAULT_SEED)).map_err(debug)?;
    let instruction = bunker.configuration(86400, &bunker.owner)?;
    bunker.send(instruction.clone()).map_err(debug)?;
    let lookup = instruction.accounts.get(2).ok_or("no lookup meta")?.pubkey;
    let account = bunker.svm.get_account(&lookup).ok_or("no lookup")?;
    assert_eq!(sdp_intents_bunker_text::WalletPolicy::parse(&account.data).map_err(debug)?.maximum().seconds(), 86400);
    assert_eq!(bunker.send(instruction), Err(Some(6002)));

    Ok(())
}
