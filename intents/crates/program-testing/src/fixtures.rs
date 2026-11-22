use anchor_v2_testing::litesvm::LiteSVM;

use base64::Engine as _;
use sdp_intents_message::solana_address;
use sdp_intents_planner::Account;
use sdp_intents_spec::Address;

use crate::{ORGANIZATIONS, TOKEN_ACCOUNT_RENT};
/// A mainnet program that a test runs, from `<crate_dir>/fixtures/<file>`. The binaries stay out of
/// git: `just fetch-programs` in `intents` fetches them and checks their pinned hashes.
pub fn fixture_program(crate_dir: &str, file: &str) -> Result<Vec<u8>, String> {
    let path = std::path::Path::new(crate_dir).join("fixtures").join(file);

    std::fs::read(&path)
        .map_err(|error| format!("cannot read {}: {error}. Run `just fetch-programs` in intents.", path.display()))
}

/// A LiteSVM that checks no signatures, as a simulation over RPC with `sigVerify` off, with
/// Lighthouse at its mainnet address for the assertions.
pub fn svm() -> Result<LiteSVM, String> {
    let mut svm = LiteSVM::new().with_sigverify(false);
    let lighthouse = fixture_program(env!("CARGO_MANIFEST_DIR"), "lighthouse.so")?;
    let address = solana_address(sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM);
    svm.add_program(address, &lighthouse).map_err(|error| format!("{error:?}"))?;

    Ok(svm)
}

/// The account at `address` in `svm`. A chain that holds no registry answers for `solana.org`
/// with the organization account that the registry would hold.
pub fn fetch(svm: &LiteSVM, address: &Address) -> Option<Account> {
    let account = svm.get_account(&solana_address(*address)).map(|account| Account {
        owner: Address(account.owner.to_bytes()),
        lamports: account.lamports,
        data: account.data,
    });

    account.or_else(|| organization(address))
}

/// Sets each account of `json` in `svm`: a list of `{ pubkey, account }` entries as RPC returns
/// them, with base64 data.
pub fn load_fixture_accounts(svm: &mut LiteSVM, json: &str) -> Result<(), String> {
    let entries: serde_json::Value = serde_json::from_str(json).map_err(debug)?;
    let entries = entries.as_array().ok_or("the fixture is not a list")?;

    entries.iter().try_for_each(|entry| {
        let text = |value: &serde_json::Value| value.as_str().map(str::to_owned).ok_or("a field is not a string");
        let account = &entry["account"];
        let encoded = account["data"].get(0).ok_or("an account has no data")?;
        let data = base64::engine::general_purpose::STANDARD.decode(text(encoded)?).map_err(debug)?;
        let owner: solana_address::Address = text(&account["owner"])?.parse().map_err(debug)?;
        let lamports = account["lamports"].as_u64().ok_or("lamports are not a number")?;
        let address: solana_address::Address = text(&entry["pubkey"])?.parse().map_err(debug)?;
        let account = solana_account::Account { lamports, data, owner, executable: false, rent_epoch: 0 };

        svm.set_account(address, account).map_err(debug)
    })
}

pub(crate) fn debug(error: impl core::fmt::Debug) -> String {
    format!("{error:?}")
}

/// An initialized SPL Token account of `owner` that holds `amount` of `mint`.
pub fn spl_token_account(
    mint: &solana_address::Address,
    owner: &solana_address::Address,
    amount: u64,
) -> solana_account::Account {
    let initialized = [1];
    let data = [mint.as_ref(), owner.as_ref(), &amount.to_le_bytes(), &[0; 36], &initialized, &[0; 56]].concat();
    let token_program = solana_address(sdp_intents_planner::TOKEN_PROGRAM);

    solana_account::Account {
        lamports: TOKEN_ACCOUNT_RENT,
        data,
        owner: token_program,
        executable: false,
        rent_epoch: 0,
    }
}

/// The account of an organization of `ORGANIZATIONS` as the registry lays it out: the
/// discriminator, the authority, the name's hash, the name's length, and the name in 64 bytes.
pub(crate) fn organization(address: &Address) -> Option<Account> {
    let organization = ORGANIZATIONS
        .into_iter()
        .find(|name| sdp_intents_registry_client::organization_address(name).is_ok_and(|found| found == *address))?;

    let name = organization.as_bytes();
    let length = u8::try_from(name.len()).ok()?;
    let padding = 64usize.checked_sub(name.len())?;

    Some(Account {
        owner: sdp_intents_registry_client::REGISTRY_PROGRAM,
        lamports: 1,
        data: [
            &sdp_intents_registry_client::ORGANIZATION_DISCRIMINATOR[..],
            &[0; 32],
            &sdp_intents_registry_client::name_hash(organization),
            &[length],
            name,
            &vec![0; padding],
        ]
        .concat(),
    })
}
