//! The user tree in LiteSVM, with the `private` build from `target/deploy/private`: the roots'
//! tail grows with each registration, then wraps, and a spend's root check scans every kept root.

#![cfg(feature = "private")]

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{Address, Id};
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, Signer, VersionedMessage, VersionedTransaction};
use private_earn::{PrivateEarnError, UsersV1, ROOTS, USERS_SEED};
use sdp_intents_bunker_proof::{tree_node, RECOVERY_FIELDS};
use solana_account::Account;

const PROGRAM: &[u8] = include_bytes!("../../target/deploy/private/private_earn.so");
const REGISTER_PROOF: &[u8; 256] = include_bytes!("../../../circuits/bunker-register/verifier/proof.solana.bin");
const REGISTER_PUBLIC: &[u8; 32] =
    include_bytes!("../../../circuits/bunker-register/verifier/public_inputs.solana.bin");

const SOL: u64 = 1_000_000_000;
const DEPTH: usize = 20;
const ERROR_CODE_OFFSET: u32 = 6_000;
/// The discriminator and the next index come first, then the next root's slot, then the frontier.
const NEXT_ROOT_SLOT: core::ops::Range<usize> = 12..14;
const ROOTS_LEN: core::ops::Range<usize> = 1294..1298;
const ROOTS_START: usize = 1298;
const ROOT_LEN: usize = 32;

const USER_REGISTRY: Address = Address::from_str_const("regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ");
const USER_RECORD_SEED: &[u8] = b"zolana/registry/v0";
const SLOT_HASHES: Address = Address::from_str_const("SysvarS1otHashes111111111111111111111111111");
const RECENT_SLOT: u64 = 5;

type Root = [u8; 32];
type Tested<T = ()> = Result<T, String>;

#[derive(Debug)]
struct Refused {
    code: Option<u32>,
    logs: Vec<String>,
}

impl Refused {
    fn is(&self, error: PrivateEarnError) -> bool {
        self.code == Some(ERROR_CODE_OFFSET.saturating_add(error as u32))
    }

    /// The compute units of the program's instruction, from the runtime's log line.
    fn units(&self) -> Tested<u64> {
        let prefix = format!("Program {} consumed ", private_earn::ID);
        let line = self.logs.iter().find_map(|line| line.strip_prefix(&prefix)).ok_or("no units in the logs")?;

        line.split_whitespace().next().and_then(|units| units.parse().ok()).ok_or_else(|| format!("bad units: {line}"))
    }
}

struct Ring {
    svm: LiteSVM,
    payer: Keypair,
}

impl Ring {
    fn new() -> Tested<Self> {
        let mut svm = LiteSVM::new().with_sigverify(false);
        svm.add_program(private_earn::ID, PROGRAM).map_err(debug)?;
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 10 * SOL).map_err(debug)?;

        Ok(Self { svm, payer })
    }

    /// Sends `instruction`, and returns its compute units.
    fn send(&mut self, instruction: Instruction) -> Result<u64, Refused> {
        let blockhash = self.svm.latest_blockhash();
        let message = Message::new_with_blockhash(&[instruction], Some(&self.payer.pubkey()), &blockhash);
        let refused = |error: String| Refused { code: None, logs: vec![error] };
        let transaction = VersionedTransaction::try_new(VersionedMessage::Legacy(message), &[&self.payer])
            .map_err(|error| refused(error.to_string()))?;
        let sent = self.svm.send_transaction(transaction);
        self.svm.expire_blockhash();

        sent.map(|meta| meta.compute_units_consumed)
            .map_err(|failed| Refused { code: custom_code(&format!("{:?}", failed.err)), logs: failed.meta.logs })
    }

    fn init_users(&mut self) -> Tested {
        let accounts = vec![
            AccountMeta::new(self.payer.pubkey(), true),
            AccountMeta::new(users(), false),
            AccountMeta::new_readonly(anchor_lang::programs::System::id(), false),
        ];
        let data = discriminator("init_users").to_vec();

        self.send(Instruction { program_id: private_earn::ID, accounts, data }).map(drop).map_err(debug)
    }

    fn register(&mut self) -> Tested<u64> {
        let data = [&discriminator("register")[..], &leaf(), &vec_bytes(REGISTER_PROOF)].concat();
        let accounts = vec![AccountMeta::new(users(), false)];

        self.send(Instruction { program_id: private_earn::ID, accounts, data }).map_err(debug)
    }

    fn users(&self) -> Tested<Account> {
        self.svm.get_account(&users()).ok_or_else(|| "the user tree is missing".to_owned())
    }

    fn holds_full_rent(&self, account: &Account) -> bool {
        account.lamports >= self.svm.minimum_balance_for_rent_exemption(UsersV1::FULL_SPACE)
    }

    /// Fills the tail to [`ROOTS`] with stand-in roots after the real ones, as after that many
    /// registrations, so the next registration wraps.
    fn fill_the_tail(&mut self) -> Tested {
        let mut account = self.users()?;
        let kept = kept_roots(&account.data)?.len();
        account.data.extend((kept..usize::from(ROOTS)).flat_map(stand_in));
        write(&mut account.data, ROOTS_LEN, &u32::from(ROOTS).to_le_bytes())?;
        write(&mut account.data, NEXT_ROOT_SLOT, &0u16.to_le_bytes())?;

        assert_eq!(account.data.len(), UsersV1::FULL_SPACE);
        assert!(self.holds_full_rent(&account));

        self.svm.set_account(users(), account).map_err(debug)
    }

    /// A `transfer_private` to a registered recipient whose proof names `root`. The proof is
    /// zeros, so the program refuses it at the root check or at the proof.
    fn transfer_naming(&mut self, root: &Root) -> Tested<Refused> {
        let recipient = [1u8; 32];
        let record = self.set_user_record(&recipient)?;
        self.set_recent_slot()?;

        let expiry = u64::MAX.to_le_bytes();
        let keys_and_salt = [0; 33 + 16];
        let no_legs_or_hashes = [0, 0, 0];
        let output_to_recipient = [&[1][..], &[0; 32], &[0], &recipient, &[0]].concat();
        let no_messages = [0];
        let private_tx_hash = [0; 32];
        let spend =
            [&expiry[..], &keys_and_salt, &no_legs_or_hashes, &output_to_recipient, &no_messages, &private_tx_hash]
                .concat();

        let private = [&[0; 256][..], root, &[0; 32 * RECOVERY_FIELDS]].concat();
        let data = [
            &discriminator("transfer_private")[..],
            &vec_bytes(&spend),
            &vec_bytes(&private),
            &RECENT_SLOT.to_le_bytes(),
        ]
        .concat();

        let pda = |seed: &[u8]| Address::find_program_address(&[seed], &private_earn::ID).0;
        let accounts = vec![
            AccountMeta::new_readonly(pda(private_earn::OWNER_SEED), false),
            AccountMeta::new_readonly(pda(private_earn::RING_AUTH_SEED), false),
            AccountMeta::new_readonly(users(), false),
            AccountMeta::new_readonly(record, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
        ];

        match self.send(Instruction { program_id: private_earn::ID, accounts, data }) {
            Ok(_) => Err("the program accepted a zero proof".to_owned()),
            Err(refused) => Ok(refused),
        }
    }

    /// The pool's user record of `owner`, with a zero nullifier key.
    fn set_user_record(&mut self, owner: &[u8; 32]) -> Tested<Address> {
        let (record, bump) = Address::find_program_address(&[USER_RECORD_SEED, owner], &USER_REGISTRY);
        let data = [&[1u8][..], owner, &[bump], &[0; 32], &[0; 34]].concat();
        let account = Account { lamports: SOL, data, owner: USER_REGISTRY, ..Account::default() };
        self.svm.set_account(record, account).map_err(debug)?;

        Ok(record)
    }

    fn set_recent_slot(&mut self) -> Tested {
        let data = [&1u64.to_le_bytes()[..], &RECENT_SLOT.to_le_bytes(), &[7; 32]].concat();
        let sysvar = Account { lamports: SOL, data, ..Account::default() };

        self.svm.set_account(SLOT_HASHES, sysvar).map_err(debug)
    }
}

/// Each registration appends a root until the tail holds [`ROOTS`], and then writes over the
/// oldest. Stand-ins fill the tail after two real registrations, so the wrap needs no thousand
/// registrations.
#[test]
fn the_tail_grows_with_each_registration_then_wraps() -> Tested {
    let mut ring = Ring::new()?;
    ring.init_users()?;
    let tree = Tree::new(4)?;

    let account = ring.users()?;
    assert_eq!(account.data.len(), ROOTS_START + ROOT_LEN);
    assert!(ring.holds_full_rent(&account));
    assert_eq!(kept_roots(&account.data)?, [tree.root(0)?]);

    let growing = ring.register()?;
    ring.register()?;
    let account = ring.users()?;
    assert_eq!(account.data.len(), ROOTS_START + 3 * ROOT_LEN);
    assert_eq!(kept_roots(&account.data)?, [tree.root(0)?, tree.root(1)?, tree.root(2)?]);

    ring.fill_the_tail()?;
    let wrapped = ring.register()?;
    let account = ring.users()?;
    let roots = kept_roots(&account.data)?;
    assert_eq!(account.data.len(), UsersV1::FULL_SPACE);
    assert_eq!(roots.get(..4), Some(&[tree.root(3)?, tree.root(1)?, tree.root(2)?, stand_in(3)][..]));
    assert_eq!(account.data.get(NEXT_ROOT_SLOT), Some(&1u16.to_le_bytes()[..]));

    ring.register()?;
    assert_eq!(kept_roots(&ring.users()?.data)?.get(1), Some(&tree.root(4)?));

    println!("register costs {growing} compute units as the tail grows, and {wrapped} after it wraps");

    Ok(())
}

/// A root in the last slot passes the check and fails at the proof. A missing root fails at the
/// check, after a scan of every slot, so a full tail against one root gives the scan's cost.
#[test]
fn the_root_check_scans_every_kept_root() -> Tested {
    let mut ring = Ring::new()?;
    ring.init_users()?;
    let missing = [9u8; 32];

    let one_root = ring.transfer_naming(&missing)?;
    assert!(one_root.is(PrivateEarnError::UnknownRoot), "{one_root:?}");

    ring.fill_the_tail()?;
    let full = ring.transfer_naming(&missing)?;
    assert!(full.is(PrivateEarnError::UnknownRoot), "{full:?}");

    let last = ring.transfer_naming(&stand_in(usize::from(ROOTS.saturating_sub(1))))?;
    assert!(last.is(PrivateEarnError::ProofRefused), "{last:?}");

    let scan = full.units()?.saturating_sub(one_root.units()?);
    println!("the scan of {} more roots costs {scan} compute units", ROOTS.saturating_sub(1));
    assert!(scan < 20_000, "the root check costs {scan} compute units");

    Ok(())
}

/// The roots of a tree whose every leaf is the registration's leaf, as the program appends them.
struct Tree {
    roots: Vec<Root>,
}

impl Tree {
    fn new(leaves: usize) -> Tested<Self> {
        let hash = |left: &Root, right: &Root| tree_node(left, right).map_err(debug);
        let mut empty = [[0u8; 32]; DEPTH];
        let mut node = [0u8; 32];

        for level in &mut empty {
            *level = node;
            node = hash(&node, &node)?;
        }

        let mut filled = empty;
        let mut roots = vec![node];

        for index in 0..leaves {
            let mut node = leaf();

            for (level, (empty, filled)) in empty.iter().zip(filled.iter_mut()).enumerate() {
                let (left, right) = if (index >> level) & 1 == 0 {
                    *filled = node;
                    (node, *empty)
                } else {
                    (*filled, node)
                };
                node = hash(&left, &right)?;
            }

            roots.push(node);
        }

        Ok(Self { roots })
    }

    /// The root after `leaves` registrations.
    fn root(&self, leaves: usize) -> Tested<Root> {
        self.roots.get(leaves).copied().ok_or_else(|| format!("the tree has no root after {leaves} leaves"))
    }
}

fn kept_roots(data: &[u8]) -> Tested<Vec<Root>> {
    let len = data.get(ROOTS_LEN).and_then(|len| len.try_into().ok()).map(u32::from_le_bytes).ok_or("no length")?;
    let roots = data.get(ROOTS_START..).ok_or("no roots")?.as_chunks::<ROOT_LEN>().0;

    roots.get(..len as usize).map(<[Root]>::to_vec).ok_or_else(|| "the length passes the roots".to_owned())
}

fn write(data: &mut [u8], at: core::ops::Range<usize>, bytes: &[u8]) -> Tested {
    data.get_mut(at).ok_or("the account is too short")?.copy_from_slice(bytes);

    Ok(())
}

fn stand_in(slot: usize) -> Root {
    let mut root = [0xee; 32];
    let (index, _) = root.split_at_mut(8);
    index.copy_from_slice(&(slot as u64).to_le_bytes());
    root
}

/// The registration proof's one public input, big-endian.
fn leaf() -> Root {
    let mut leaf = *REGISTER_PUBLIC;
    leaf.reverse();
    leaf
}

fn users() -> Address {
    Address::find_program_address(&[USERS_SEED], &private_earn::ID).0
}

fn discriminator(name: &str) -> [u8; 8] {
    let digest = anchor_lang::sha256(format!("global:{name}").as_bytes());
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

fn vec_bytes(bytes: &[u8]) -> Vec<u8> {
    [&(bytes.len() as u32).to_le_bytes()[..], bytes].concat()
}

fn custom_code(error: &str) -> Option<u32> {
    let (_, rest) = error.split_once("Custom(")?;
    let (code, _) = rest.split_once(')')?;

    code.parse().ok()
}

fn debug(error: impl std::fmt::Debug) -> String {
    format!("{error:?}")
}
