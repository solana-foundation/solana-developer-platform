//! What the surfnet tests share: the local services, the placed programs, and the tokens that a
//! spend moves through the program's buffer.

use std::time::Duration;

use sdp_intents_chain::{CachedRpc, SimulateIn};
use sdp_intents_compiler::Catalog;
use sdp_intents_planner::{Plan, ShieldedLeg};
use sdp_intents_privacy_rings::{Endpoints, Shielded};
use sdp_intents_private_earn_spike::inner::{self, Legs, Planned};
use sdp_intents_private_earn_spike::program::{self, PROGRAM, REGISTRY};
use sdp_intents_private_earn_spike::surfnet::Sent;
use sdp_intents_private_earn_spike::Rpc;
use sdp_intents_spec::mint::{mint_decimals, MintAccount};
use sdp_intents_spec::Address as SpecAddress;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer as _;
use spr_client::{fetch_asset_id, SprIndexer};
use spr_interface::pda;

pub const RPC: &str = "http://127.0.0.1:8899";
pub const WS: &str = "ws://127.0.0.1:8900";
pub const INDEXER: &str = "http://127.0.0.1:8784";
pub const PROVER: &str = "http://127.0.0.1:3001";
pub const USDC: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const KAMINO_USDC_VAULT: Address = Address::from_str_const("HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E");
/// The pool tree and the protocol config of Zolana's localnet snapshot.
pub const TREE: Address = Address::from_str_const("777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor");
const PROTOCOL_CONFIG: Address = Address::from_str_const("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");
const DEPLOY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../programs/target/deploy/");

/// 100 tokens of a 6-decimal asset, a round amount.
pub const AMOUNT: u64 = 100_000_000;
/// The float of each mint in the buffer, larger than any one call draws.
pub const FLOAT: u64 = 1_000_000_000;

/// The surfnet, the pool's indexer, and the definitions that the inner intents plan from.
pub struct Services {
    pub runtime: tokio::runtime::Runtime,
    pub rpc: Rpc,
    pub ring: Shielded,
    pub indexer: SprIndexer,
    pub catalog: Catalog,
}

impl Services {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            runtime: tokio::runtime::Runtime::new().map_err(text)?,
            rpc: Rpc::new(RPC),
            ring: Shielded::connect(&Endpoints {
                rpc: RPC.to_owned(),
                indexer: INDEXER.to_owned(),
                prover: PROVER.to_owned(),
                tree: TREE,
            }),
            indexer: SprIndexer::new(INDEXER),
            catalog: inner::catalog()?,
        })
    }

    /// A new account cache for each plan, so that no plan reads an account as an earlier plan
    /// cached it before a transaction changed it.
    pub fn chain(&self) -> CachedRpc {
        self.runtime.block_on(async { CachedRpc::new(RPC, WS, Duration::from_secs(2), SimulateIn::Process) })
    }

    pub fn plan(&self, request: &str, legs: &Legs) -> Result<Planned, String> {
        self.runtime.block_on(inner::plan(&self.chain(), &self.catalog, request, legs))
    }

    /// What the buffer's account of `to` gains when the inner intent of `request` runs after the
    /// spend pays `amount` of `from`, from the planner's own simulation.
    pub fn quote(&self, request: &str, from: &Token, amount: u64, to: &Token) -> Result<u64, String> {
        let legs = Legs { withdrawals: vec![leg(from, amount)], deposits: Vec::new() };
        let planned = self.plan(request, &legs)?;

        self.runtime.block_on(inner::quote(&self.chain(), &planned, SpecAddress(to.buffer_account().to_bytes())))
    }

    /// Places the ring program from `ring_program`, a file that `recipe` builds, and the registry,
    /// funds `payer`, and registers the ring when the surfnet has none.
    pub fn place_programs(&self, payer: &Address, ring_program: &str, recipe: &str) -> Result<(), String> {
        let admin = Keypair::new();
        let read = |name: &str| {
            std::fs::read(format!("{DEPLOY}{name}")).map_err(|cause| format!("{name}: {cause}. Run `{recipe}`."))
        };

        self.rpc.fund(&admin.pubkey(), 10_000_000_000)?;
        self.rpc.fund(payer, 10_000_000_000)?;
        self.rpc.write_program(&PROGRAM, &read(ring_program)?)?;
        self.rpc.write_program(&REGISTRY, &read("registry.so")?)?;
        self.rpc.set_program_authority(&PROGRAM, &admin.pubkey())?;

        if !self.rpc.exists(&program::ring_config())? {
            let init = program::init_ring(&admin.pubkey(), &PROTOCOL_CONFIG);
            self.rpc.send(&[init], &admin, &Keypair::new().pubkey())?;
        }

        Ok(())
    }
}

/// A mint as a test moves it: its token program, its decimals, and the pool's id for it.
#[derive(Clone, Copy, Debug)]
pub struct Token {
    pub mint: Address,
    pub program: Address,
    pub decimals: u8,
    pub asset_id: u64,
}

impl Token {
    /// Registers the mint with the pool when it is not, with `payer` paying, and reads what the
    /// test needs of it.
    pub fn new(services: &Services, payer: &Keypair, mint: Address) -> Result<Self, String> {
        services.ring.register_asset(payer, mint).map_err(text)?;
        let account = services.rpc.client().get_account(&mint).map_err(text)?;
        let owner = SpecAddress(account.owner.to_bytes());
        let mint_account = MintAccount { owner: &owner, data: &account.data };
        let decimals = mint_decimals(&SpecAddress(mint.to_bytes()), Some(mint_account)).ok_or("not a mint")?;
        let asset_id = fetch_asset_id(&spr_client::SolanaRpc::new(RPC.to_owned()), mint).map_err(text)?;

        Ok(Self { mint, program: account.owner, decimals, asset_id })
    }

    pub fn buffer_account(&self) -> Address {
        pda::associated_token_address_with_program(&program::buffer(), &self.mint, &self.program)
    }

    /// `amount` rounded down to the grid, a step of 0.01 of the token.
    pub fn round_down(&self, amount: u64) -> u64 {
        let step = 10u64.checked_pow(u32::from(self.decimals.saturating_sub(2)));

        step.and_then(|step| amount.checked_div(step)?.checked_mul(step)).unwrap_or(0)
    }
}

/// A leg of `amount` of `token` that pays or draws the buffer.
pub fn leg(token: &Token, amount: u64) -> ShieldedLeg {
    let address = |address: Address| SpecAddress(address.to_bytes());

    ShieldedLeg { account: address(program::buffer()), asset: address(token.mint), amount }
}

/// The interface's one output, the share mint, in borsh.
pub fn share_mint(plan: &Plan) -> Result<Address, String> {
    let outputs = plan.intents.first().map(|intent| intent.outputs.as_slice()).unwrap_or_default();
    let mint = outputs.first_chunk::<32>().ok_or("the plan has no share mint")?;

    Ok(Address::new_from_array(*mint))
}

pub fn report(step: &str, sent: &Sent) {
    println!(
        "   {step}: {} bytes as v0 with a lookup table (limit 1,232); sent as {} at {} bytes; {} compute units",
        sent.v0_size, sent.sent_as, sent.sent_size, sent.compute_units
    );
}

pub fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
