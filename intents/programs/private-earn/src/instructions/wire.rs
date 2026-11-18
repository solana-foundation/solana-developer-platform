//! Each instruction's data is its discriminator, then its arguments in order, because clients build
//! these bytes by hand: `sdp_intents_private_earn_spike::bunker::program` and the service.

use alloc::format;
use alloc::vec::Vec;

use anchor_lang::InstructionData;

use crate::instruction;

fn discriminator(name: &str) -> [u8; 8] {
    *anchor_lang::sha256(format!("global:{name}").as_bytes()).first_chunk::<8>().unwrap()
}

fn vec_bytes(bytes: &[u8]) -> Vec<u8> {
    [&u32::try_from(bytes.len()).unwrap().to_le_bytes()[..], bytes].concat()
}

const SPEND: [u8; 2] = [1, 2];
const CHECK: [u8; 1] = [3];

#[test]
fn execute() {
    let args = crate::ExecuteArgs { pool_accounts: 9, spend: &SPEND, check: &CHECK };
    let expected = [&discriminator("execute")[..], &[9], &vec_bytes(&SPEND), &vec_bytes(&CHECK)].concat();

    assert_eq!(instruction::Execute { args }.data(), expected);
}

#[cfg(feature = "private")]
mod private {
    use super::*;
    use crate::{ExecutePrivateArgs, RegisterArgs, ShieldPrivateArgs, TransferPrivateArgs};

    const PRIVATE: [u8; 3] = [4, 5, 6];
    const RECENT: u64 = 42;

    fn spend_private_recent() -> Vec<u8> {
        [vec_bytes(&SPEND), vec_bytes(&PRIVATE), RECENT.to_le_bytes().to_vec()].concat()
    }

    #[test]
    fn execute_private() {
        let args =
            ExecutePrivateArgs { pool_accounts: 9, spend: &SPEND, check: &CHECK, private: &PRIVATE, recent: RECENT };
        let arguments =
            [&[9][..], &vec_bytes(&SPEND), &vec_bytes(&CHECK), &vec_bytes(&PRIVATE), &RECENT.to_le_bytes()].concat();

        assert_eq!(
            instruction::ExecutePrivate { args }.data(),
            [&discriminator("execute_private")[..], &arguments].concat()
        );
    }

    #[test]
    fn shield_private() {
        let args = ShieldPrivateArgs { spend: &SPEND, private: &PRIVATE, recent: RECENT };
        let expected = [&discriminator("shield_private")[..], &spend_private_recent()].concat();

        assert_eq!(instruction::ShieldPrivate { args }.data(), expected);
    }

    #[test]
    fn transfer_private() {
        let args = TransferPrivateArgs { spend: &SPEND, private: &PRIVATE, recent: RECENT };
        let expected = [&discriminator("transfer_private")[..], &spend_private_recent()].concat();

        assert_eq!(instruction::TransferPrivate { args }.data(), expected);
    }

    #[test]
    fn register() {
        let leaf = [7; 32];
        let args = RegisterArgs { leaf, proof: &PRIVATE };
        let expected = [&discriminator("register")[..], &leaf, &vec_bytes(&PRIVATE)].concat();

        assert_eq!(instruction::Register { args }.data(), expected);
    }
}
