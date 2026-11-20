//! A LiteSVM with the ring program, and what its tests share.

// Each test binary uses a part of this module.
#![allow(dead_code)]

use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, Signer, VersionedMessage, VersionedTransaction};
use private_earn::PrivateEarnError;
use sdp_intents_inner_intent::{InnerError, SLOT_HASHES};
use solana_account::Account;

pub const SOL: u64 = 1_000_000_000;

pub type Tested<T = ()> = Result<T, String>;

#[derive(Debug)]
pub struct Refused {
    pub code: Option<u32>,
    pub logs: Vec<String>,
}

impl From<String> for Refused {
    fn from(error: String) -> Self {
        Self { code: None, logs: vec![error] }
    }
}

impl Refused {
    pub fn is(&self, error: PrivateEarnError) -> bool {
        self.code.map(anchor_lang::Error::Custom) == Some(error.into())
    }

    pub fn is_inner(&self, error: InnerError) -> bool {
        self.code == Some(u32::from(error))
    }
}

pub struct TestRing {
    pub svm: LiteSVM,
    pub payer: Keypair,
}

impl TestRing {
    pub fn new(program: &[u8]) -> Tested<Self> {
        let mut svm = LiteSVM::new().with_sigverify(false);
        svm.add_program(private_earn::ID, program).map_err(debug)?;
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 10 * SOL).map_err(debug)?;

        Ok(Self { svm, payer })
    }

    pub fn funded(&mut self) -> Tested<Keypair> {
        let keypair = Keypair::new();
        self.svm.airdrop(&keypair.pubkey(), SOL).map_err(debug)?;

        Ok(keypair)
    }

    /// Sends `instruction`, and returns its compute units.
    pub fn send(&mut self, instruction: Instruction) -> Result<u64, Refused> {
        self.send_signed(instruction, &[])
    }

    /// Sends `instruction`, paid by the ring's payer and signed by `signers` too.
    pub fn send_signed(&mut self, instruction: Instruction, signers: &[&Keypair]) -> Result<u64, Refused> {
        let blockhash = self.svm.latest_blockhash();
        let message = Message::new_with_blockhash(&[instruction], Some(&self.payer.pubkey()), &blockhash);
        let all: Vec<&Keypair> = [&self.payer].into_iter().chain(signers.iter().copied()).collect();
        let transaction = VersionedTransaction::try_new(VersionedMessage::Legacy(message), &all)
            .map_err(|error| Refused::from(error.to_string()))?;
        let sent = self.svm.send_transaction(transaction);
        self.svm.expire_blockhash();

        sent.map(|meta| meta.compute_units_consumed)
            .map_err(|failed| Refused { code: custom_code(&format!("{:?}", failed.err)), logs: failed.meta.logs })
    }

    /// Makes `slot` the only slot that the SlotHashes sysvar holds.
    pub fn set_recent_slot(&mut self, slot: u64) -> Tested {
        let data = [&1u64.to_le_bytes()[..], &slot.to_le_bytes(), &[7; 32]].concat();
        let sysvar = Account { lamports: SOL, data, ..Account::default() };

        self.svm.set_account(SLOT_HASHES, sysvar).map_err(debug)
    }
}

pub fn pda(seed: &[u8]) -> Address {
    Address::find_program_address(&[seed], &private_earn::ID).0
}

pub fn discriminator(name: &str) -> [u8; 8] {
    let digest = anchor_lang::sha256(format!("global:{name}").as_bytes());
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

pub fn vec_bytes(bytes: &[u8]) -> Tested<Vec<u8>> {
    let len = u32::try_from(bytes.len()).map_err(debug)?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}

fn custom_code(error: &str) -> Option<u32> {
    let (_, rest) = error.split_once("Custom(")?;
    let (code, _) = rest.split_once(')')?;

    code.parse().ok()
}

pub fn debug(error: impl std::fmt::Debug) -> String {
    format!("{error:?}")
}
