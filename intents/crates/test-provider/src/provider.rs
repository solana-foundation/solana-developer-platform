use std::sync::Mutex;

use solana_commitment_config::CommitmentConfig;
use solana_keypair::Keypair;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_signer::Signer as _;

use sdp_intents_client::message::{LookupTable, MessageVersion, WireMessage};
use sdp_intents_client::{json, rpc};
use sdp_intents_planner::{Account, AccountMeta, Budget, Instruction, Transaction};
use sdp_intents_spec::mint::{mint_decimals, MintAccount};
use sdp_intents_spec::{AccountRole, Address};

use crate::requests::{DepositRequest, Format};
/// The wallet that receives each deposit. It needs no key, because it only receives.
const WALLET: &str = "ProviderWa11et11111111111111111111111111111";
const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/// The rent-exempt minimum of an account with no data.
const ORDER_RENT: u64 = 890_880;

pub(crate) struct Provider {
    rpc: RpcClient,
    format: Mutex<Format>,
}

impl Provider {
    pub(crate) fn format(&self) -> Result<Format, String> {
        self.format.lock().map(|format| *format).map_err(|_| "the format lock is poisoned".to_owned())
    }

    pub fn new(url: String) -> Self {
        Self {
            rpc: RpcClient::new_with_commitment(url, CommitmentConfig::confirmed()),
            format: Mutex::new(Format { version: MessageVersion::V1, lookup_table: None }),
        }
    }

    pub fn set_format(&self, format: Format) -> Result<(), String> {
        *self.format.lock().map_err(|_| "the format lock is poisoned".to_owned())? = format;
        Ok(())
    }

    pub async fn deposit(&self, request: &DepositRequest) -> Result<Vec<u8>, String> {
        let order = Keypair::new();
        let format = self.format()?;
        let transaction = transaction(&self.rpc, request, &order).await?;
        signed(&self.rpc, &transaction, format, &order).await
    }
}
/// The deposit: a new order account, funded by the rent payer, then the owner's transfer to the
/// receiving wallet.
async fn transaction(rpc: &RpcClient, call: &DepositRequest, order: &Keypair) -> Result<Transaction, String> {
    let owner = call.inputs.owner;
    let asset = call.inputs.asset;
    let amount = call.inputs.amount;
    let fee_payer = call.payers.fee;
    let rent_payer = call.payers.rent;
    let priority_fee_lamports = call.priority_fee_lamports;
    let order_address = Address(order.pubkey().to_bytes());

    let mint = rpc.get_account(&rpc::solana_address(asset)).await.map_err(|error| error.to_string())?;
    let mint = MintAccount { owner: &Address(mint.owner.to_bytes()), data: &mint.data };
    let decimals = mint_decimals(&asset, Some(mint)).ok_or("the asset is not a mint")?;
    let token_program = address(TOKEN_PROGRAM)?;
    let ata = |wallet: &Address| {
        sdp_intents_engine::associated_token_account(wallet, &asset, &token_program).ok_or_else(|| "no ATA".to_owned())
    };

    let create_order = Instruction {
        program: Address::default(),
        accounts: vec![meta(rent_payer, AccountRole::WritableSigner), meta(order_address, AccountRole::WritableSigner)],
        data: [&0u32.to_le_bytes()[..], &ORDER_RENT.to_le_bytes(), &0u64.to_le_bytes(), &[0; 32]].concat(),
    };

    let pay_wallet = Instruction {
        program: token_program,
        accounts: vec![
            meta(ata(&owner)?, AccountRole::Writable),
            meta(asset, AccountRole::Readonly),
            meta(ata(&address(WALLET)?)?, AccountRole::Writable),
            meta(owner, AccountRole::ReadonlySigner),
        ],
        data: [&[12u8][..], &amount.to_le_bytes(), &[decimals]].concat(),
    };

    Ok(Transaction {
        fee_payer,
        instructions: vec![create_order, pay_wallet],
        budget: Budget {
            compute_unit_limit: 60_000,
            loaded_accounts_data_size_limit: 256 * 1024,
            heap_size: 32 * 1024,
        },
        priority_fee_lamports,
    })
}

/// The transaction in wire form, of `format`, signed by the order account. The other signatures
/// are empty.
async fn signed(
    rpc: &RpcClient,
    transaction: &Transaction,
    format: Format,
    order: &Keypair,
) -> Result<Vec<u8>, String> {
    let tables = match format.lookup_table {
        Some(table) => vec![lookup_table(rpc, table).await?],
        None => Vec::new(),
    };

    let (blockhash, _) = rpc
        .get_latest_blockhash_with_commitment(CommitmentConfig::confirmed())
        .await
        .map_err(|error| error.to_string())?;

    let message =
        WireMessage::compile(transaction, blockhash, format.version, &tables).map_err(|error| error.to_string())?;

    let order_address = Address(order.pubkey().to_bytes());
    let signatures: Vec<[u8; 64]> = message
        .signers()
        .iter()
        .map(|key| match *key == order_address {
            true => <[u8; 64]>::from(order.sign_message(message.bytes())),
            false => [0; 64],
        })
        .collect();

    message.signed(&signatures).map_err(|error| error.to_string())
}

async fn lookup_table(rpc: &RpcClient, address: Address) -> Result<LookupTable, String> {
    let account = rpc.get_account(&rpc::solana_address(address)).await.map_err(|error| error.to_string())?;
    let account = Account { owner: Address(account.owner.to_bytes()), lamports: account.lamports, data: account.data };

    LookupTable::read(address, Some(&account)).map_err(|error| error.to_string())
}

fn meta(address: Address, role: AccountRole) -> AccountMeta {
    AccountMeta { address, role }
}

fn address(text: &str) -> Result<Address, String> {
    json::from_base58(text).ok_or_else(|| format!("`{text}` is not an address"))
}
