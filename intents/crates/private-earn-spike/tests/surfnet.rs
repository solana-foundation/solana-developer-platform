//! Private vault positions on a surfnet, once for each vault protocol. An owner shields an asset,
//! then one `execute` turns it into a private note of the vault's shares, and another turns the
//! share note back into a note of the asset. The program's buffer holds a float of each mint: the
//! spend pays the buffer and takes the note from the float, and the inner intent, a vault deposit or
//! withdrawal that the SDP planner plans from the definitions, refills it.
//!
//! The ring program, the registry, and the planner know no protocol: only the intent's
//! implementation, vault, and asset change. Every public amount is on a grid of 0.01 of its token,
//! and the wallet rounds what it asks for down, so the float keeps the remainder. The test also
//! shows the refusals of a spend bound to another call and of tampered inner instructions.
//!
//! It needs a surfnet with Privacy Rings and the published definitions (`just surfnet`, then the
//! e2e or the playground setup), Photon and the prover (`just zolana`), and the built programs
//! (`just build-programs`). The test places this branch's ring program and registry, and funds the
//! float with cheatcodes. The tests share the surfnet, so they run one at a time. From `intents`:
//!
//!   cargo test -p sdp-intents-private-earn-spike --test surfnet -- --ignored --nocapture --test-threads 1

use std::time::{Duration, Instant};

use sdp_intents_chain::{CachedRpc, SimulateIn};
use sdp_intents_compiler::Catalog;
use sdp_intents_planner::{Plan, ShieldedLeg};
use sdp_intents_privacy_rings::{Amount, Endpoints, Leg, NoteOut, Shielded, ShieldedWallet, Statement};
use sdp_intents_private_earn_spike::inner::{self, CheckCall, Legs, Planned};
use sdp_intents_private_earn_spike::program::{self, PROGRAM, REGISTRY};
use sdp_intents_private_earn_spike::ring::{Deposit, RingDraft, Withdrawal};
use sdp_intents_private_earn_spike::surfnet::Sent;
use sdp_intents_private_earn_spike::Rpc;
use sdp_intents_spec::Address as SpecAddress;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer as _;
use spr_client::{fetch_asset_id, sign_transaction, SprIndexer, UtxoScan};
use spr_interface::pda;
use spr_keypair::{ShieldedKeypair, SigningKey};
use spr_transaction::{select_spend, AssetRegistry, WalletUtxo};

const RPC: &str = "http://127.0.0.1:8899";
const WS: &str = "ws://127.0.0.1:8900";
const INDEXER: &str = "http://127.0.0.1:8784";
const PROVER: &str = "http://127.0.0.1:3001";
const USDC: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const USDT: Address = Address::from_str_const("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
const KAMINO_USDC_VAULT: Address = Address::from_str_const("HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E");
const JUPITER_USDT_VAULT: Address = Address::from_str_const("F7tLdeF2YZZex9MR8HgGggyFiz7UU2UgUube2tmfwNPE");
/// The pool tree and the protocol config of Zolana's localnet snapshot.
const TREE: Address = Address::from_str_const("777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor");
const PROTOCOL_CONFIG: Address = Address::from_str_const("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");
const DEPLOY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../programs/target/deploy/");

/// 100 tokens of a 6-decimal asset, a round amount.
const AMOUNT: u64 = 100_000_000;
/// The float of each mint in the buffer, larger than any one call draws.
const FLOAT: u64 = 1_000_000_000;
/// Anchor numbers the program's errors from 6000. `WrongAction` is the fourth, and
/// `FloatDecreased` the fifth.
const WRONG_ACTION: &str = "0x1773";
const FLOAT_DECREASED: &str = "0x1774";

#[test]
#[ignore = "needs a surfnet with Privacy Rings, the published definitions, Photon, and the prover"]
fn private_kamino_shares() {
    round_trip(Protocol::Kamino).unwrap();
}

#[test]
#[ignore = "needs a surfnet with Privacy Rings, the published definitions, Photon, and the prover"]
fn private_jupiter_lend_shares() {
    round_trip(Protocol::JupiterLend).unwrap();
}

/// A vault protocol: its two implementations in `intents/definitions`, a vault, and its asset.
#[derive(Clone, Copy, Debug)]
enum Protocol {
    Kamino,
    JupiterLend,
}

impl Protocol {
    fn implementations(self) -> [&'static str; 2] {
        match self {
            Self::Kamino => ["kamino-deposit", "kamino-withdraw"],
            Self::JupiterLend => ["jupiter-lend-deposit", "jupiter-lend-withdraw"],
        }
    }

    fn vault(self) -> Address {
        match self {
            Self::Kamino => KAMINO_USDC_VAULT,
            Self::JupiterLend => JUPITER_USDT_VAULT,
        }
    }

    fn asset(self) -> Address {
        match self {
            Self::Kamino => USDC,
            Self::JupiterLend => USDT,
        }
    }
}

/// A mint as the test moves it: its token program, its grid step, and the pool's id for it.
#[derive(Clone, Copy, Debug)]
struct Token {
    mint: Address,
    program: Address,
    step: u64,
    asset_id: u64,
}

impl Token {
    /// Registers the mint with the pool when it is not, and reads what the test needs of it.
    fn new(run: &Run, mint: Address) -> Result<Self, String> {
        run.ring.register_asset(&run.owner.keypair, mint).map_err(text)?;
        let account = run.rpc.client().get_account(&mint).map_err(text)?;
        let decimals = *account.data.get(44).ok_or("not a mint")?;
        let step = 10u64.checked_pow(u32::from(decimals.saturating_sub(2))).ok_or("overflow")?;
        let asset_id = fetch_asset_id(&spr_client::SolanaRpc::new(RPC.to_owned()), mint).map_err(text)?;

        Ok(Self { mint, program: account.owner, step, asset_id })
    }

    fn buffer_account(&self) -> Address {
        pda::associated_token_address_with_program(&program::buffer(), &self.mint, &self.program)
    }

    /// `amount` rounded down to the grid.
    fn round_down(&self, amount: u64) -> u64 {
        amount.checked_div(self.step).and_then(|steps| steps.checked_mul(self.step)).unwrap_or(0)
    }
}

/// What the test holds for one run: the services, the owner, and the protocol.
struct Run {
    runtime: tokio::runtime::Runtime,
    rpc: Rpc,
    ring: Shielded,
    indexer: SprIndexer,
    catalog: Catalog,
    owner: Owner,
    protocol: Protocol,
}

/// One direction of a round trip: the spend pays `paid` of `from` to the buffer, and takes `taken`
/// of `to` from the float into a note.
#[derive(Clone, Copy)]
struct Move {
    from: Token,
    paid: u64,
    to: Token,
    taken: u64,
}

#[derive(Clone, Copy)]
enum Direction {
    In,
    Out,
}

fn round_trip(protocol: Protocol) -> Result<(), String> {
    let run = Run::new(protocol)?;
    let asset = Token::new(&run, protocol.asset())?;
    println!("{protocol:?}: shield {AMOUNT} units of {} for {}", asset.mint, run.owner.address());
    shield(&run, &asset)?;

    let paid_in = Legs { withdrawals: vec![leg(&asset, AMOUNT)], deposits: Vec::new() };
    let share_mint = share_mint(&run.plan(&run.request(Direction::In, AMOUNT, 1), &paid_in)?.plan)?;
    let shares = Token::new(&run, share_mint)?;
    fund_float(&run, &[asset, shares])?;

    println!("   enter: {AMOUNT} units become a private note of {share_mint}");
    let quoted = run.quote(Direction::In, &asset, AMOUNT, &shares)?;
    let entry = Move { from: asset, paid: AMOUNT, to: shares, taken: shares.round_down(quoted) };
    println!("   the vault quotes {quoted} shares; the note takes {}", entry.taken);
    let check = run.check(Direction::In, &entry)?;
    refusals(&run, &entry, &check)?;
    run.execute(&entry, &check, "enter")?;

    println!("   exit: the share note becomes a private note of {}", asset.mint);
    let quoted = run.quote(Direction::Out, &shares, entry.taken, &asset)?;
    let exit = Move { from: shares, paid: entry.taken, to: asset, taken: asset.round_down(quoted) };
    println!("   the vault quotes {quoted} units; the note takes {}", exit.taken);
    let check = run.check(Direction::Out, &exit)?;
    run.execute(&exit, &check, "exit")?;

    let loss = AMOUNT.checked_sub(exit.taken).ok_or("the owner got back more than the deposit")?;
    println!("   the round trip cost {loss} units of {AMOUNT}; the float keeps what rounding left");

    Ok(())
}

impl Run {
    fn new(protocol: Protocol) -> Result<Self, String> {
        let run = Self {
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
            owner: Owner::new()?,
            protocol,
        };
        place_programs(&run.rpc, &run.owner)?;

        Ok(run)
    }

    /// The inner intent in the plan request's JSON. The owner pays the fee and the rent; the buffer
    /// is the intent's owner and signs only by CPI.
    fn request(&self, direction: Direction, amount: u64, minimum: u64) -> String {
        let [deposit, withdraw] = self.protocol.implementations();
        let (interface, implementation, amounts) = match direction {
            Direction::In => ("vault.deposit", deposit, format!(r#""amount": "{amount}", "minShares": "{minimum}""#)),
            Direction::Out => {
                ("vault.withdraw", withdraw, format!(r#""shares": "{amount}", "minAmount": "{minimum}""#))
            }
        };
        let (owner, buffer) = (self.owner.address(), program::buffer());
        let (vault, asset) = (self.protocol.vault(), self.protocol.asset());

        format!(
            r#"{{"spec": "sdp-intents@1.0", "kind": "plan", "payers": {{"fee": "{owner}", "rent": "{owner}"}},
              "intents": [{{"interface": "solana.org/{interface}@^1", "implementation": "solana.org/{implementation}@^1",
                "inputs": {{"owner": "{buffer}", "vault": "{vault}", "asset": "{asset}", {amounts}}}}}]}}"#
        )
    }

    /// A new account cache for each plan, so that no plan reads an account as an earlier plan
    /// cached it before a transaction changed it.
    fn chain(&self) -> CachedRpc {
        self.runtime.block_on(async { CachedRpc::new(RPC, WS, Duration::from_secs(2), SimulateIn::Process) })
    }

    fn plan(&self, request: &str, legs: &Legs) -> Result<Planned, String> {
        let chain = self.chain();

        self.runtime.block_on(inner::plan(&chain, &self.catalog, request, legs))
    }

    /// What the buffer's account of `to` gains when the intent runs after the spend pays `amount` of
    /// `from`, from the planner's own simulation.
    fn quote(&self, direction: Direction, from: &Token, amount: u64, to: &Token) -> Result<u64, String> {
        let legs = Legs { withdrawals: vec![leg(from, amount)], deposits: Vec::new() };
        let planned = self.plan(&self.request(direction, amount, 1), &legs)?;
        let chain = self.chain();

        self.runtime.block_on(inner::quote(&chain, &planned, SpecAddress(to.buffer_account().to_bytes())))
    }

    /// The inner intent of `call`, planned after the spend's two legs, with the note's amount as its
    /// minimum, so the vault refills what the note takes.
    fn check(&self, direction: Direction, call: &Move) -> Result<CheckCall, String> {
        let legs = Legs { withdrawals: vec![leg(&call.from, call.paid)], deposits: vec![leg(&call.to, call.taken)] };
        let planned = self.plan(&self.request(direction, call.paid, call.taken), &legs)?;

        CheckCall::from_plan(&planned.plan, &self.owner.address())
    }

    /// Sends `call`, then checks the owner's notes and that the float did not shrink.
    fn execute(&self, call: &Move, check: &CheckCall, step: &str) -> Result<(), String> {
        let floats = [call.from, call.to].map(|token| self.rpc.token_amount(&token.buffer_account()));
        let instruction = execute_instruction(self, call, check, &[0; 32])?;
        let sent = self.rpc.send(&[instruction], &self.owner.keypair, &Keypair::new().pubkey())?;
        report(step, &sent);

        let paid_back = await_balance(self, &call.to, |balance| balance == call.taken)?;
        await_balance(self, &call.from, |balance| balance == 0)?;
        println!("   the owner holds {paid_back} of {} privately, and none of {}", call.to.mint, call.from.mint);

        for (token, before) in [call.from, call.to].iter().zip(floats) {
            let after = self.rpc.token_amount(&token.buffer_account())?;
            assert!(after >= before?, "the float of {} shrank", token.mint);
        }

        Ok(())
    }
}

/// A spend bound to another call fails the program's check, tampered inner instructions fail the
/// registry's, and a spend that takes more of the float than the inner intent refills fails the
/// float rule.
fn refusals(run: &Run, call: &Move, check: &CheckCall) -> Result<(), String> {
    let misbound = execute_instruction(run, call, check, &[1; 32])?;
    let failure = run.rpc.simulate_failure(&[misbound], &run.owner.keypair)?.ok_or("the program accepts it")?;
    assert!(failure.contains(WRONG_ACTION), "{failure}");

    let mut tampered = CheckCall { data: check.data.clone(), accounts: check.accounts.clone() };
    if let Some(last) = tampered.data.last_mut() {
        *last ^= 1;
    }
    let refused = execute_instruction(run, call, &tampered, &[0; 32])?;
    let failure = run.rpc.simulate_failure(&[refused], &run.owner.keypair)?.ok_or("the registry accepts it")?;
    assert!(failure.contains(&format!("{REGISTRY} failed")), "{failure}");
    let greedy = Move { taken: call.taken.checked_mul(2).ok_or("overflow")?, ..*call };
    let overdrawn = execute_instruction(run, &greedy, check, &[0; 32])?;
    let failure = run.rpc.simulate_failure(&[overdrawn], &run.owner.keypair)?.ok_or("the program accepts it")?;
    assert!(failure.contains(FLOAT_DECREASED), "{failure}");
    println!("   refused: a spend bound to another call, tampered inner instructions, and a spend that takes");
    println!("   twice what the vault refills");

    Ok(())
}

/// An `execute` of `call` with `check`. A nonzero `tamper` binds the spend to another hash.
fn execute_instruction(run: &Run, call: &Move, check: &CheckCall, tamper: &[u8; 32]) -> Result<Instruction, String> {
    let owner = &run.owner;
    let notes = owner_notes(run, &call.from, call.paid)?;
    let buffer = program::buffer();
    let withdrawal =
        Withdrawal { mint: call.from.mint, amount: call.paid, recipient: buffer, token_program: call.from.program };
    let deposit = Deposit {
        mint: call.to.mint,
        asset_id: call.to.asset_id,
        amount: call.taken,
        authority: buffer,
        token_program: call.to.program,
    };
    let draft = RingDraft::new(&owner.shielded, owner.address(), notes, &withdrawal, &deposit)?;
    let hash = program::execute_hash(draft.pool_accounts()?, check);
    let bound: [u8; 32] =
        core::array::from_fn(|index| hash.get(index).copied().unwrap_or(0) ^ tamper.get(index).copied().unwrap_or(0));
    let started = Instant::now();
    let spend = draft.prove(&owner.shielded, bound, &run.indexer, PROVER)?;
    println!("   proved the spend in {:.1} s", started.elapsed().as_secs_f64());

    program::execute(&spend.accounts, &spend.data, check).ok_or_else(|| "the call is too large".to_owned())
}

fn leg(token: &Token, amount: u64) -> ShieldedLeg {
    let address = |address: Address| SpecAddress(address.to_bytes());

    ShieldedLeg { account: address(program::buffer()), asset: address(token.mint), amount }
}

/// The interface's one output, the share mint, in borsh.
fn share_mint(plan: &Plan) -> Result<Address, String> {
    let outputs = plan.intents.first().map(|intent| intent.outputs.as_slice()).unwrap_or_default();
    let mint = outputs.first_chunk::<32>().ok_or("the plan has no share mint")?;

    Ok(Address::new_from_array(*mint))
}

/// The float that SDP funds before the program serves a mint. A cheatcode stands in for it here.
fn fund_float(run: &Run, tokens: &[Token]) -> Result<(), String> {
    tokens.iter().try_for_each(|token| run.rpc.set_token_amount(&program::buffer(), &token.mint, FLOAT, &token.program))
}

/// Places the ring program and the registry, and registers the ring when the surfnet has none.
fn place_programs(rpc: &Rpc, owner: &Owner) -> Result<(), String> {
    let admin = Keypair::new();
    let read = |name: &str| {
        std::fs::read(format!("{DEPLOY}{name}.so"))
            .map_err(|cause| format!("{name}.so: {cause}. Run `just build-programs`."))
    };
    rpc.fund(&admin.pubkey(), 10_000_000_000)?;
    rpc.fund(&owner.address(), 10_000_000_000)?;
    rpc.write_program(&PROGRAM, &read("private_earn")?)?;
    rpc.write_program(&REGISTRY, &read("registry")?)?;
    rpc.set_program_authority(&PROGRAM, &admin.pubkey())?;

    if !rpc.exists(&program::ring_config())? {
        rpc.send(&[program::init_ring(&admin.pubkey(), &PROTOCOL_CONFIG)], &admin, &Keypair::new().pubkey())?;
    }

    Ok(())
}

fn shield(run: &Run, asset: &Token) -> Result<(), String> {
    let owner = &run.owner;
    run.rpc.set_token_amount(&owner.address(), &asset.mint, AMOUNT, &asset.program)?;
    run.ring.register(&owner.wallet).map_err(text)?;

    let value = Amount { asset: asset.mint, amount: AMOUNT };
    let statement = Statement {
        notes: vec![NoteOut { owner: owner.address(), value }],
        deposits: vec![Leg { account: owner.address(), value }],
        withdrawals: Vec::new(),
    };
    let prepared = run.ring.prepare(&owner.wallet, owner.address(), &statement, PROVER).map_err(text)?;
    let transaction = sign_transaction(prepared.message.message, &[&owner.keypair]).map_err(text)?;
    run.rpc.client().send_and_confirm_transaction(&transaction).map_err(text)?;

    run.ring.await_balance(&owner.wallet, value, Duration::from_secs(60)).map_err(text)
}

/// The owner's notes of `token` that cover `amount`.
fn owner_notes(run: &Run, token: &Token, amount: u64) -> Result<Vec<WalletUtxo>, String> {
    let registry = AssetRegistry::new(vec![(token.asset_id, token.mint)]).map_err(text)?;
    let scan = UtxoScan::new(&run.owner.shielded, &registry).fetch(&run.indexer).map_err(text)?;

    select_spend(scan.spendable.utxos(), token.mint, amount).map_err(text)
}

fn await_balance(run: &Run, token: &Token, reached: impl Fn(u64) -> bool) -> Result<u64, String> {
    let deadline = Instant::now().checked_add(Duration::from_secs(60)).ok_or("overflow")?;

    loop {
        let balance = run.ring.balance(&run.owner.wallet, token.mint).map_err(text)?;

        if reached(balance) {
            return Ok(balance);
        }

        if Instant::now() >= deadline {
            return Err(format!("the private balance of {} stays at {balance}", token.mint));
        }

        std::thread::sleep(Duration::from_secs(1));
    }
}

/// One owner: the Solana key, the shielded keys of the same seed, and the driver's wallet.
struct Owner {
    keypair: Keypair,
    shielded: ShieldedKeypair,
    wallet: ShieldedWallet,
}

impl Owner {
    fn new() -> Result<Self, String> {
        let seed: [u8; 32] = Keypair::new().secret_bytes().to_owned();
        let shielded = ShieldedKeypair::from_keypair(SigningKey::from_ed25519_bytes(&seed)).map_err(text)?;
        let wallet = ShieldedWallet::from_seed(&seed).map_err(text)?;

        Ok(Self { keypair: Keypair::new_from_array(seed), shielded, wallet })
    }

    fn address(&self) -> Address {
        self.keypair.pubkey()
    }
}

fn report(step: &str, sent: &Sent) {
    println!(
        "   {step}: {} bytes as v0 with a lookup table (limit 1,232); sent as {} at {} bytes; {} compute units",
        sent.v0_size, sent.sent_as, sent.sent_size, sent.compute_units
    );
}

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
