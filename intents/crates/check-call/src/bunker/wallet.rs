use sdp_intents_planner::Instruction;
use sdp_intents_registry_client::{account_discriminator, instruction_discriminator};
use sdp_intents_spec::{AccountRole, Address};

use super::{addresses, meta, open_instruction, BUNKER_PROGRAM, SYSTEM_PROGRAM};

pub const WALLET_LOOKUP_SEED: &[u8] = sdp_intents_bunker_text::BUNKER_WALLET_LOOKUP_SEED;

pub fn wallet_lookup_address(vault: &Address) -> Result<Address, String> {
    solana_address::Address::try_find_program_address(
        &[WALLET_LOOKUP_SEED, &vault.0],
        &solana_address::Address::new_from_array(BUNKER_PROGRAM.0),
    )
    .map(|(address, _)| Address(address.to_bytes()))
    .ok_or_else(|| "the vault has no wallet lookup address".to_owned())
}

pub fn wallet_maximum(data: &[u8]) -> Option<super::MessageAge> {
    sdp_intents_bunker_text::WalletPolicy::parse(data).ok().map(|policy| policy.maximum())
}

pub fn wallet_lookup_owner(data: &[u8]) -> Option<Address> {
    sdp_intents_bunker_text::WalletPolicy::parse(data).ok().map(|policy| policy.owner())
}

pub fn wallet_registration(payer: &Address, owner: &Address, opened: bool) -> Result<Vec<Instruction>, String> {
    let addresses = addresses(owner)?;
    let register = Instruction {
        program: BUNKER_PROGRAM,
        accounts: vec![
            meta(*payer, AccountRole::WritableSigner),
            meta(addresses.bunker, AccountRole::Readonly),
            meta(addresses.vault, AccountRole::Readonly),
            meta(wallet_lookup_address(&addresses.vault)?, AccountRole::Writable),
            meta(SYSTEM_PROGRAM, AccountRole::Readonly),
        ],
        data: instruction_discriminator("register_wallet").to_vec(),
    };

    Ok(match opened {
        true => vec![register],
        false => vec![open_instruction(payer, owner, &addresses.bunker), register],
    })
}

pub fn bunker_owner(data: &[u8]) -> Option<Address> {
    if data.len() != 50 || data.get(..8)? != account_discriminator("BunkerV1") {
        return None;
    }

    Some(Address(*data.get(8..40)?.first_chunk::<32>()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lookup_binds_its_version_owner_and_reserved_bytes() {
        assert_eq!(WALLET_LOOKUP_SEED, b"wallet");
        assert_eq!(sdp_intents_bunker_text::WALLET_LOOKUP_DISCRIMINATOR, account_discriminator("WalletLookupV1"));
        let owner = Address([3; 32]);
        let mut data = [account_discriminator("WalletLookupV1").as_slice(), &[1], &owner.0, &[255], &[0; 6]].concat();
        assert_eq!(wallet_lookup_owner(&data), Some(owner));
        data[46] = 1;
        assert_eq!(wallet_lookup_owner(&data), None);
        data[46] = 0;
        data[8] = 2;
        assert_eq!(wallet_lookup_owner(&data), None);
    }
}
