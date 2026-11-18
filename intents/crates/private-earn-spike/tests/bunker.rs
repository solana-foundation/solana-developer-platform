//! A bunker owner's private spends on a surfnet (`DESIGN.md`, 4.17). The owner's wallet signs only
//! text: the derivation message once, then each spend's text. A relayer builds, proves, and pays for
//! everything, and the shared PDA owns the notes, so no transaction names the owner.
//!
//! The owner registers, shields USDC from a public account into a note, pays part of it privately
//! to another owner of the pool, and turns the rest into a note of Kamino vault shares. The
//! owner's notes come back from the chain alone, from the recovery records. A spend whose text the
//! owner did not sign fails, and so does a transfer whose text names another amount.
//!
//! It needs what `tests/surfnet.rs` needs, the ring program built with its `private` feature
//! (`just build-private-earn`), and the circuits' keys (`just bunker-keys`). From `intents`:
//!
//!   cargo test -p sdp-intents-private-earn-spike --test bunker -- --ignored --nocapture

use std::time::{Duration, Instant};

use sdp_intents_chain::{CachedRpc, SimulateIn};
use sdp_intents_compiler::Catalog;
use sdp_intents_planner::{Plan, ShieldedLeg};
use sdp_intents_privacy_rings::{Amount, Endpoints, Shielded, ShieldedWallet};
use sdp_intents_private_earn_spike::bunker::chain::{recent_slot, registered_leaves, unspent_notes};
use sdp_intents_private_earn_spike::bunker::notes::BunkerNote;
use sdp_intents_private_earn_spike::bunker::owner::{derivation_message, BunkerOwner};
use sdp_intents_private_earn_spike::bunker::program::{self as private, execute_private_hash, known_roots, users};
use sdp_intents_private_earn_spike::bunker::prove::{prove_registration, prove_spend};
use sdp_intents_private_earn_spike::bunker::spend::{execute_text, private_arg, Payee, ShieldText, SpendPlan};
use sdp_intents_private_earn_spike::bunker::tree::UserTree;
use sdp_intents_private_earn_spike::bunker::witness::{padded_text, SpendWitness};
use sdp_intents_private_earn_spike::inner::{self, CheckCall, Legs, Planned};
use sdp_intents_private_earn_spike::program::{self, PROGRAM, REGISTRY};
use sdp_intents_private_earn_spike::ring::{Deposit, RingSpend, Withdrawal};
use sdp_intents_private_earn_spike::surfnet::Sent;
use sdp_intents_private_earn_spike::Rpc;
use sdp_intents_spec::Address as SpecAddress;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer as _;
use spr_client::user_registry::resolve_registered_address;
use spr_client::{fetch_asset_id, SprIndexer};
use spr_interface::pda;
use spr_keypair::ShieldedAddress;
use spr_transaction::Mint;

const RPC: &str = "http://127.0.0.1:8899";
const WS: &str = "ws://127.0.0.1:8900";
const INDEXER: &str = "http://127.0.0.1:8784";
const PROVER: &str = "http://127.0.0.1:3001";
const USDC: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const KAMINO_USDC_VAULT: Address = Address::from_str_const("HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E");
/// The pool tree and the protocol config of Zolana's localnet snapshot.
const TREE: Address = Address::from_str_const("777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor");
const PROTOCOL_CONFIG: Address = Address::from_str_const("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");
const DEPLOY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../programs/target/deploy/");
/// The cluster that a build of the ring program with no cluster feature names.
const CLUSTER: &str = "mainnet";
/// 100 USDC, a round amount.
const AMOUNT: u64 = 100_000_000;
/// What the owner pays another owner of the pool: 40 USDC.
const PAID: u64 = 40_000_000;
const FLOAT: u64 = 1_000_000_000;
/// How long a spend stays valid.
const EXPIRY_SECONDS: u64 = 600;
/// Anchor numbers the program's errors from 6000, and `ProofRefused` is the eighth.
const PROOF_REFUSED: &str = "0x1777";

#[test]
#[ignore = "needs a surfnet with Privacy Rings, the published definitions, Photon, the prover, and the circuits' keys"]
fn a_bunker_owner_earns_privately() {
    run().unwrap();
}

fn run() -> Result<(), String> {
    let bunker = Bunker::new()?;
    bunker.register()?;

    let usdc = Token::new(&bunker, USDC)?;
    bunker.shield(&usdc)?;
    let [note] = bunker.notes(&[usdc])?[..] else { return Err("the owner holds one note after the shield".to_owned()) };
    println!("   the owner's note comes back from the chain alone: {} units of {}", note.amount, note.mint.asset);

    let change = bunker.transfer(&usdc, note)?;
    bunker.enter_kamino(&usdc, change)?;

    Ok(())
}

/// A mint as the test moves it: its token program, its decimals, and the pool's id for it.
#[derive(Clone, Copy, Debug)]
struct Token {
    mint: Address,
    program: Address,
    decimals: u8,
    asset_id: u64,
}

impl Token {
    fn new(bunker: &Bunker, mint: Address) -> Result<Self, String> {
        bunker.ring.register_asset(&bunker.relayer, mint).map_err(text)?;
        let account = bunker.rpc.client().get_account(&mint).map_err(text)?;
        let decimals = *account.data.get(44).ok_or("not a mint")?;
        let asset_id = fetch_asset_id(&spr_client::SolanaRpc::new(RPC.to_owned()), mint).map_err(text)?;

        Ok(Self { mint, program: account.owner, decimals, asset_id })
    }

    fn pool_mint(&self) -> Mint {
        Mint::new(self.mint, self.asset_id)
    }

    fn buffer_account(&self) -> Address {
        pda::associated_token_address_with_program(&program::buffer(), &self.mint, &self.program)
    }

    fn round_down(&self, amount: u64) -> u64 {
        let step = 10u64.pow(u32::from(self.decimals.saturating_sub(2)));

        amount.checked_div(step).and_then(|steps| steps.checked_mul(step)).unwrap_or(0)
    }
}

/// The services, the relayer that pays every transaction, and the owner. `wallet` stands in for
/// the owner's wallet, such as Solflare: the test uses it only to sign text.
struct Bunker {
    runtime: tokio::runtime::Runtime,
    rpc: Rpc,
    ring: Shielded,
    indexer: SprIndexer,
    catalog: Catalog,
    relayer: Keypair,
    wallet: Keypair,
    owner: BunkerOwner,
    tree_id: u16,
}

impl Bunker {
    fn new() -> Result<Self, String> {
        let wallet = Keypair::new();
        let derivation = wallet.sign_message(&derivation_message(&wallet.pubkey()));
        let tree_id = (0..=u16::MAX).find(|id| pda::tree(*id) == TREE).ok_or("no tree id names the tree")?;

        let bunker = Self {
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
            relayer: Keypair::new(),
            owner: BunkerOwner::new(wallet.pubkey(), derivation.into())?,
            wallet,
            tree_id,
        };
        bunker.place_programs()?;

        Ok(bunker)
    }

    /// Places the ring program with its private instructions, and the registry, then creates the
    /// ring and the user tree when the surfnet has neither.
    fn place_programs(&self) -> Result<(), String> {
        let admin = Keypair::new();
        let read = |path: &str| {
            std::fs::read(format!("{DEPLOY}{path}"))
                .map_err(|cause| format!("{path}: {cause}. Run `just build-programs build-private-earn`."))
        };

        self.rpc.fund(&admin.pubkey(), 10_000_000_000)?;
        self.rpc.fund(&self.relayer.pubkey(), 10_000_000_000)?;
        self.rpc.write_program(&PROGRAM, &read("private/private_earn.so")?)?;
        self.rpc.write_program(&REGISTRY, &read("registry.so")?)?;
        self.rpc.set_program_authority(&PROGRAM, &admin.pubkey())?;

        if !self.rpc.exists(&program::ring_config())? {
            self.rpc.send(
                &[program::init_ring(&admin.pubkey(), &PROTOCOL_CONFIG)],
                &admin,
                &Keypair::new().pubkey(),
            )?;
        }

        if !self.rpc.exists(&users())? {
            self.rpc.send(&[private::init_users(&self.relayer.pubkey())], &self.relayer, &Keypair::new().pubkey())?;
        }

        Ok(())
    }

    /// Adds the owner's leaf to the user tree, with a proof that the relayer makes from the owner's
    /// derivation signature. The leaf hides the owner.
    fn register(&self) -> Result<(), String> {
        let started = Instant::now();
        let proof = prove_registration(&self.owner)?;
        println!("register: proved in {:.1} s", started.elapsed().as_secs_f64());

        let instruction = private::register(&self.owner.leaf()?, &proof).ok_or("the proof does not fit")?;
        report("register", &self.rpc.send(&[instruction], &self.relayer, &Keypair::new().pubkey())?);

        let tree = self.tree()?;
        let roots = known_roots(&self.rpc.data(&users())?)?;
        assert!(roots.contains(&tree.root()?), "the chain's leaves give a root that the program does not keep");

        Ok(())
    }

    fn tree(&self) -> Result<UserTree, String> {
        UserTree::new(registered_leaves(&self.rpc)?)
    }

    fn notes(&self, tokens: &[Token]) -> Result<Vec<BunkerNote>, String> {
        let mints: Vec<Mint> = tokens.iter().map(Token::pool_mint).collect();

        unspent_notes(&self.rpc, &self.owner, &mints, self.tree_id)
    }
}

/// A spend that the owner signs: the text, padded, and the `private` argument, once the owner's
/// signature is in the proof.
struct Signed {
    padded: Vec<u8>,
    private: Vec<u8>,
}

/// The text of a spend: as the owner signs it, and as the program renders it. They differ only in
/// a transfer's masked values.
struct Texts<'a> {
    signed: &'a str,
    public: &'a str,
    recipient: Option<&'a ShieldedAddress>,
}

impl<'a> Texts<'a> {
    fn plain(text: &'a str) -> Self {
        Self { signed: text, public: text, recipient: None }
    }
}

impl Bunker {
    /// The circuit's proof that the owner signed `texts` for `spend`. `sign` stands in for the
    /// owner's wallet, so a test can sign other text.
    fn sign(&self, spend: &RingSpend, texts: &Texts<'_>, sign: impl Fn(&[u8]) -> [u8; 64]) -> Result<Signed, String> {
        let padded = padded_text(texts.signed)?;
        let public = padded_text(texts.public)?;
        let witness = SpendWitness::new(&self.owner, &self.tree()?, spend, &public, texts.recipient)?;
        let (users_root, records) = (witness.users_root, witness.records);

        let started = Instant::now();
        let proof = prove_spend(&self.wallet.pubkey(), &sign(&padded), &padded, witness)?;
        println!(
            "   proved the owner's signature of {} bytes in {:.1} s",
            padded.len(),
            started.elapsed().as_secs_f64()
        );

        Ok(Signed { padded, private: private_arg(&proof, &users_root, &records) })
    }

    fn owner_signs(&self) -> impl Fn(&[u8]) -> [u8; 64] + '_ {
        |message| self.wallet.sign_message(message).into()
    }

    /// Deposits USDC from a public account into a new note of the owner. The text names the
    /// deposit, and a spend that the owner did not sign that text for fails.
    fn shield(&self, usdc: &Token) -> Result<(), String> {
        let depositor = Keypair::new();
        self.rpc.set_token_amount(&depositor.pubkey(), &usdc.mint, AMOUNT, &usdc.program)?;
        println!("shield: {AMOUNT} units of {} from {}", usdc.mint, depositor.pubkey());

        let deposit = Deposit {
            mint: usdc.mint,
            asset_id: usdc.asset_id,
            amount: AMOUNT,
            authority: depositor.pubkey(),
            token_program: usdc.program,
        };
        let (deposits, outputs) = ([deposit], [(usdc.pool_mint(), AMOUNT)]);
        let plan = self.plan(&[], &[], &deposits, &outputs, None);
        let draft = plan.draft(&self.indexer)?;
        let expiry = draft.expiry();
        let spend = self.prove_pool(&plan, draft, [0; 32])?;
        let recent = recent_slot(&self.rpc)?;

        let shield = ShieldText {
            amount: AMOUNT,
            decimals: usdc.decimals,
            mint: &usdc.mint,
            depositor: &depositor.pubkey(),
            cluster: CLUSTER,
            expiry,
            recent,
        };
        let text = shield.render();
        println!("   the owner signs: {text}");

        // A page that shows the owner other text gets a proof of that text, which the program's
        // own rendering refuses.
        let other = ShieldText { amount: AMOUNT / 2, ..shield }.render();
        let forged = self.sign(&spend, &Texts::plain(&other), self.owner_signs())?;
        let refused =
            private::shield_private(&spend.accounts, &spend.data, &forged.private, recent.slot).ok_or("too large")?;
        let failure = self
            .rpc
            .simulate_failure_with(&[refused], &self.relayer, &[&depositor])?
            .ok_or("the program accepts it")?;
        assert!(failure.contains(PROOF_REFUSED), "{failure}");
        println!("   refused: a proof with the owner's signature of other text");

        let signed = self.sign(&spend, &Texts::plain(&text), self.owner_signs())?;
        assert_eq!(signed.padded.get(..text.len()), Some(text.as_bytes()));
        let instruction =
            private::shield_private(&spend.accounts, &spend.data, &signed.private, recent.slot).ok_or("too large")?;
        report("shield", &self.rpc.send_with(&[instruction], &self.relayer, &[&depositor], &Keypair::new().pubkey())?);

        Ok(())
    }

    fn plan<'a>(
        &'a self,
        notes: &'a [BunkerNote],
        withdrawals: &'a [Withdrawal],
        deposits: &'a [Deposit],
        outputs: &'a [(Mint, u64)],
        payee: Option<&'a Payee>,
    ) -> SpendPlan<'a> {
        SpendPlan {
            owner: &self.owner,
            notes,
            withdrawals,
            deposits,
            outputs,
            payee,
            payer: self.relayer.pubkey(),
            tree_id: self.tree_id,
            expiry: now().saturating_add(EXPIRY_SECONDS),
        }
    }

    fn prove_pool(
        &self,
        plan: &SpendPlan<'_>,
        draft: sdp_intents_private_earn_spike::ring::RingDraft,
        hash: [u8; 32],
    ) -> Result<RingSpend, String> {
        let started = Instant::now();
        let spend = plan.prove(draft, hash, &self.indexer, PROVER)?;
        println!("   proved the pool's spend in {:.1} s", started.elapsed().as_secs_f64());

        Ok(spend)
    }
}

impl Bunker {
    /// Pays `PAID` of the owner's USDC note to another owner of the pool, and keeps the rest as a
    /// new note. The text names the recipient, and the amount and the mint stay private. A proof
    /// of a text that names another amount fails. The recipient finds the note with its own keys.
    fn transfer(&self, usdc: &Token, note: BunkerNote) -> Result<BunkerNote, String> {
        let recipient = ShieldedWallet::from_seed(Keypair::new().secret_bytes()).map_err(text)?;
        self.rpc.fund(&recipient.address(), 1_000_000_000)?;
        self.ring.register(&recipient).map_err(text)?;
        let resolved = resolve_registered_address(&spr_client::SolanaRpc::new(RPC.to_owned()), recipient.address())
            .map_err(text)?;
        println!("transfer: {PAID} of {} units to {}", note.amount, recipient.address());

        let payee = Payee { address: resolved.address, mint: usdc.pool_mint(), amount: PAID };
        let kept = note.amount.checked_sub(PAID).ok_or("the note holds less than the transfer")?;
        let (notes, outputs) = ([note], [(usdc.pool_mint(), kept)]);
        let plan = self.plan(&notes, &[], &[], &outputs, Some(&payee));
        let draft = plan.draft(&self.indexer)?;
        let recent = recent_slot(&self.rpc)?;
        let texts = payee.texts(CLUSTER, draft.expiry(), &recent)?;
        let spend = self.prove_pool(&plan, draft, [0; 32])?;
        let record = private::user_record(&recipient.address());
        println!("   the owner signs: {}", texts.signed);
        println!("   the program renders: {}", texts.public);

        let other = Payee { amount: PAID / 4, ..payee }.texts(CLUSTER, 0, &recent)?.signed;
        let lying = Texts { signed: &other, public: &texts.public, recipient: Some(&payee.address) };
        assert!(self.sign(&spend, &lying, self.owner_signs()).is_err(), "a proof of a text that names another amount");
        println!("   refused: no proof holds for a text that names another amount");

        let honest = Texts { signed: &texts.signed, public: &texts.public, recipient: Some(&payee.address) };
        let signed = self.sign(&spend, &honest, self.owner_signs())?;
        let instruction =
            private::transfer_private(&spend.accounts, &spend.data, &signed.private, &record, recent.slot)
                .ok_or("too large")?;
        report("transfer", &self.rpc.send(&[instruction], &self.relayer, &Keypair::new().pubkey())?);

        let paid = Amount { asset: usdc.mint, amount: PAID };
        self.ring.await_balance(&recipient, paid, Duration::from_secs(60)).map_err(text)?;
        println!("   the recipient holds {PAID} privately");

        let [change] = self.notes(&[*usdc])?[..] else {
            return Err("the owner holds one note after the transfer".to_owned());
        };
        assert_eq!(change.amount, kept);

        Ok(change)
    }

    /// Turns the owner's USDC note into a note of Kamino vault shares: the spend pays the buffer,
    /// takes the shares from the float into a new note, and the vault deposit refills the float.
    fn enter_kamino(&self, usdc: &Token, note: BunkerNote) -> Result<(), String> {
        let paid_in = Legs { withdrawals: vec![leg(usdc, note.amount)], deposits: Vec::new() };
        let share_mint = share_mint(&self.plan_inner(&self.request(note.amount, 1), &paid_in)?.plan)?;
        let shares = Token::new(self, share_mint)?;
        for token in [usdc, &shares] {
            self.rpc.set_token_amount(&program::buffer(), &token.mint, FLOAT, &token.program)?;
        }

        let quoted = self.quote(usdc, note.amount, &shares)?;
        let taken = shares.round_down(quoted);
        println!("enter: {} units become a private note of {taken} shares of {share_mint}", note.amount);

        let legs = Legs { withdrawals: vec![leg(usdc, note.amount)], deposits: vec![leg(&shares, taken)] };
        let planned = self.plan_inner(&self.request(note.amount, taken), &legs)?;
        let (check, expires_at) = CheckCall::message_from_plan(&planned.plan, &self.relayer.pubkey())?;
        let intent_text = &planned.plan.intents.first().ok_or("the plan has no intent")?.text;

        let withdrawal = Withdrawal {
            mint: usdc.mint,
            amount: note.amount,
            recipient: program::buffer(),
            token_program: usdc.program,
        };
        let deposit = Deposit {
            mint: shares.mint,
            asset_id: shares.asset_id,
            amount: taken,
            authority: program::buffer(),
            token_program: shares.program,
        };
        let (notes, withdrawals, deposits) = ([note], [withdrawal], [deposit]);
        let outputs = [(shares.pool_mint(), taken)];
        let plan = self.plan(&notes, &withdrawals, &deposits, &outputs, None);
        let draft = plan.draft(&self.indexer)?;
        let hash = execute_private_hash(draft.pool_accounts()?, &check);
        let spend = self.prove_pool(&plan, draft, hash)?;

        let recent = recent_slot(&self.rpc)?;
        let text = execute_text(intent_text, CLUSTER, expires_at, &recent);
        println!("   the owner signs: {text}");
        let signed = self.sign(&spend, &Texts::plain(&text), self.owner_signs())?;
        let instruction: Instruction =
            private::execute_private(&spend.accounts, &spend.data, &check, &signed.private, recent.slot)
                .ok_or("too large")?;
        report("enter", &self.rpc.send(&[instruction], &self.relayer, &Keypair::new().pubkey())?);

        let held = self.notes(&[*usdc, shares])?;
        let [share_note] = held.as_slice() else {
            return Err(format!("the owner holds {} notes, not one", held.len()));
        };
        assert_eq!((share_note.mint.asset, share_note.amount), (shares.mint, taken));
        println!("   the owner holds {taken} shares privately, and no USDC note");

        Ok(())
    }

    /// The vault deposit in the plan request's JSON. The relayer pays the fee and the rent; the
    /// buffer is the intent's owner and signs only by CPI.
    fn request(&self, amount: u64, min_shares: u64) -> String {
        let (relayer, buffer) = (self.relayer.pubkey(), program::buffer());

        format!(
            r#"{{"spec": "sdp-intents@1.0", "kind": "plan", "payers": {{"fee": "{relayer}", "rent": "{relayer}"}},
              "intents": [{{"interface": "solana.org/vault.deposit@^1", "implementation": "solana.org/kamino-deposit@^1",
                "inputs": {{"owner": "{buffer}", "vault": "{KAMINO_USDC_VAULT}", "asset": "{USDC}",
                  "amount": "{amount}", "minShares": "{min_shares}"}}}}]}}"#
        )
    }

    fn chain(&self) -> CachedRpc {
        self.runtime.block_on(async { CachedRpc::new(RPC, WS, Duration::from_secs(2), SimulateIn::Process) })
    }

    fn plan_inner(&self, request: &str, legs: &Legs) -> Result<Planned, String> {
        self.runtime.block_on(inner::plan(&self.chain(), &self.catalog, request, legs))
    }

    fn quote(&self, from: &Token, amount: u64, to: &Token) -> Result<u64, String> {
        let legs = Legs { withdrawals: vec![leg(from, amount)], deposits: Vec::new() };
        let planned = self.plan_inner(&self.request(amount, 1), &legs)?;

        self.runtime.block_on(inner::quote(&self.chain(), &planned, SpecAddress(to.buffer_account().to_bytes())))
    }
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

fn report(step: &str, sent: &Sent) {
    println!(
        "   {step}: {} bytes as v0 with a lookup table (limit 1,232); sent as {} at {} bytes; {} compute units",
        sent.v0_size, sent.sent_as, sent.sent_size, sent.compute_units
    );
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
