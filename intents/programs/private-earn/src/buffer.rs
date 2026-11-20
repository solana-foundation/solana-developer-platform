//! The buffer: the PDA that holds the program's float of each asset and share mint, and that runs
//! every inner intent. A call may move the float only within the call. A user's spend draws from
//! the float, and the inner intent refills it, so a user takes out only what the vault pays in.
//!
//! [`OpenFloat::close`] walks every account of the call after it runs. So a buffer token account
//! that the call creates counts from zero, and one that leaves the buffer fails. The buffer's own
//! lamports count as one more balance. Only the amounts may change: a delegate or a close authority
//! could take the float after the call.

use alloc::vec::Vec;
use core::ops::Range;

use anchor_lang::prelude::*;
#[cfg(feature = "private")]
use sdp_intents_engine::token::MINT;
use sdp_intents_engine::token::{is_token_account, AMOUNT, CLOSE_AUTHORITY, DELEGATE, OWNER};
#[cfg(feature = "private")]
use sdp_intents_spec::mint::{mint_decimals, MintAccount};
use sdp_intents_spec::Address as SpecAddress;

use crate::error::PrivateEarnError;

pub const BUFFER_SEED: &[u8] = b"buffer";

const MINT_AND_OWNER: Range<usize> = 0..64;
/// The delegate, the state, the native reserve, the delegated amount, and the close authority.
const AFTER_AMOUNT: Range<usize> = 72..165;
const AFTER_AMOUNT_LEN: usize = 93;
const STATE: usize = 108;
const STATE_INITIALIZED: u8 = 1;
/// The tag of a `COption` that holds nothing.
const NONE_TAG: [u8; 4] = [0; 4];
/// 0.01 SOL, the grid step of the buffer's lamports.
#[cfg(feature = "private")]
const LAMPORTS_GRID_STEP: u64 = 10_000_000;

/// How much each balance of the buffer may gain in a call. None may lose.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FloatBound {
    NoDecrease,
    /// At most one grid step: 0.01 of its token. A spend fixes its amounts in its proof, and a
    /// vault pays a little more by the time that the call lands, so the owner's note takes the
    /// amount rounded down. The step also limits what a page that sets a smaller note keeps.
    #[cfg(feature = "private")]
    AtMostOneGridStep,
}

/// The buffer's balances before a call.
#[must_use = "a float that opens must close after the call"]
pub(crate) struct OpenFloat {
    lamports: u64,
    token_accounts: Vec<(Address, BufferTokenAccount)>,
}

/// What the float reads of a token account that the buffer owns.
#[derive(Clone, Copy, PartialEq, Eq)]
struct BufferTokenAccount {
    mint_and_owner: [u8; 64],
    amount: u64,
    after_amount: [u8; AFTER_AMOUNT_LEN],
}

impl OpenFloat {
    /// Reads the buffer's lamports and each of its token accounts among `accounts`.
    pub(crate) fn open(buffer: &AccountView, accounts: &[AccountView]) -> Result<Self> {
        let token_accounts = unique(accounts).try_fold(Vec::new(), |mut read, view| {
            if let Some(account) = BufferTokenAccount::read(view, buffer.address())? {
                read.push((*view.address(), account));
            }

            Ok::<_, Error>(read)
        })?;

        Ok(Self { lamports: buffer.lamports(), token_accounts })
    }

    /// Fails unless each balance of the buffer among `accounts` ends within `bound` of where it
    /// started. A token account that the call creates starts at zero, with no delegate and no
    /// close authority.
    pub(crate) fn close(self, buffer: &AccountView, accounts: &[AccountView], bound: FloatBound) -> Result<()> {
        check_gain(self.lamports, buffer.lamports(), bound.lamports_step())?;

        let all_read_again =
            self.token_accounts.iter().all(|(address, _)| accounts.iter().any(|view| view.address() == address));
        require!(all_read_again, PrivateEarnError::WrongAccount);

        unique(accounts).try_for_each(|view| {
            let before = self.token_accounts.iter().find(|(address, _)| address == view.address());
            let after = BufferTokenAccount::read(view, buffer.address())?;

            match (before.map(|(_, before)| before), after) {
                (Some(_), None) => Err(PrivateEarnError::AccountLeftBuffer.into()),
                (None, None) => Ok(()),
                (Some(before), Some(after)) => {
                    require!(before.same_but_amount(&after), PrivateEarnError::FloatAuthorityChanged);
                    check_gain(before.amount, after.amount, bound.token_step(view, accounts)?)
                }
                (None, Some(after)) => {
                    require!(after.is_plain(), PrivateEarnError::FloatAuthorityChanged);
                    check_gain(0, after.amount, bound.token_step(view, accounts)?)
                }
            }
        })
    }
}

impl FloatBound {
    /// The most that a token account may gain, or `None` for any gain.
    #[cfg_attr(not(feature = "private"), allow(unused_variables))]
    fn token_step(self, token_account: &AccountView, accounts: &[AccountView]) -> Result<Option<u64>> {
        match self {
            FloatBound::NoDecrease => Ok(None),
            #[cfg(feature = "private")]
            FloatBound::AtMostOneGridStep => grid_step(token_account, accounts).map(Some),
        }
    }

    fn lamports_step(self) -> Option<u64> {
        match self {
            FloatBound::NoDecrease => None,
            #[cfg(feature = "private")]
            FloatBound::AtMostOneGridStep => Some(LAMPORTS_GRID_STEP),
        }
    }
}

fn check_gain(before: u64, after: u64, step: Option<u64>) -> Result<()> {
    let gained = after.checked_sub(before).ok_or(PrivateEarnError::FloatDecreased)?;
    require!(step.is_none_or(|step| gained <= step), PrivateEarnError::FloatChanged);

    Ok(())
}

/// Each account of `accounts` once, at its first place.
fn unique(accounts: &[AccountView]) -> impl Iterator<Item = &AccountView> {
    accounts
        .iter()
        .enumerate()
        .filter(|(at, view)| !accounts.iter().take(*at).any(|earlier| earlier.address() == view.address()))
        .map(|(_, view)| view)
}

impl BufferTokenAccount {
    /// The token account's fields, or `None` when the account is not a Token or Token-2022 account
    /// that `buffer` owns.
    fn read(view: &AccountView, buffer: &Address) -> Result<Option<Self>> {
        let data = view.try_borrow()?;

        if !is_token_account(&SpecAddress(*view.owner().as_array()), &data) || data.get(OWNER) != Some(buffer.as_ref())
        {
            return Ok(None);
        }

        let field = |range: Range<usize>| data.get(range).ok_or(PrivateEarnError::BadData);
        let amount = field(AMOUNT)?.first_chunk::<8>().ok_or(PrivateEarnError::BadData)?;

        Ok(Some(Self {
            mint_and_owner: field(MINT_AND_OWNER)?.try_into().map_err(|_| PrivateEarnError::BadData)?,
            amount: u64::from_le_bytes(*amount),
            after_amount: field(AFTER_AMOUNT)?.try_into().map_err(|_| PrivateEarnError::BadData)?,
        }))
    }

    fn same_but_amount(&self, other: &Self) -> bool {
        self.mint_and_owner == other.mint_and_owner && self.after_amount == other.after_amount
    }

    /// Initialized, with no delegate and no close authority, as a new token account is.
    fn is_plain(&self) -> bool {
        let field = |at: usize| self.after_amount.get(at.saturating_sub(AFTER_AMOUNT.start)..);
        let holds_none =
            |range: Range<usize>| field(range.start).and_then(|bytes| bytes.first_chunk::<4>()) == Some(&NONE_TAG);

        holds_none(DELEGATE)
            && holds_none(CLOSE_AUTHORITY)
            && field(STATE).and_then(|bytes| bytes.first()) == Some(&STATE_INITIALIZED)
    }
}

#[cfg(feature = "private")]
/// 0.01 of the token of `token_account`, from its mint among `accounts`: 10^(decimals - 2), or 1
/// for a mint of 2 decimals or fewer.
fn grid_step(token_account: &AccountView, accounts: &[AccountView]) -> Result<u64> {
    let data = token_account.try_borrow()?;
    let mint = data.get(MINT).ok_or(PrivateEarnError::BadData)?;
    let mint = accounts.iter().find(|view| view.address().as_ref() == mint).ok_or(PrivateEarnError::WrongAccount)?;
    let decimals = decimals(mint).ok_or(PrivateEarnError::WrongAccount)?;

    Ok(10u64.checked_pow(u32::from(decimals.saturating_sub(2))).ok_or(PrivateEarnError::BadData)?)
}

/// The decimals of `mint`, or `None` when it is not a mint of either token program.
#[cfg(feature = "private")]
pub(crate) fn decimals(mint: &AccountView) -> Option<u8> {
    let data = mint.try_borrow().ok()?;
    let owner = SpecAddress(*mint.owner().as_array());

    mint_decimals(&SpecAddress(*mint.address().as_array()), Some(MintAccount { owner: &owner, data: &data }))
}

#[cfg(test)]
mod tests {
    use anchor_lang::testing::AccountBuffer;
    use sdp_intents_spec::token::{MINT, TOKEN_PROGRAM};

    use super::*;

    const BUFFER: [u8; 32] = [1; 32];
    const MINT_ADDRESS: [u8; 32] = [2; 32];
    const TOKEN_ACCOUNT: [u8; 32] = [3; 32];
    const SYSTEM: [u8; 32] = [0; 32];
    /// A mint of 6 decimals, whose grid step is 10,000.
    const DECIMALS: u8 = 6;

    type Buffer = AccountBuffer<512>;

    fn account(address: [u8; 32], owner: [u8; 32], data: &[u8], lamports: u64) -> Buffer {
        let buffer = Buffer::new();
        buffer.init(address, owner, data.len(), false, true, false);
        buffer.write_data(data);
        buffer.set_lamports(lamports);
        buffer
    }

    fn token_data(amount: u64, delegate_tag: u8) -> [u8; 165] {
        let mut data = [0; 165];
        data[MINT].copy_from_slice(&MINT_ADDRESS);
        data[OWNER].copy_from_slice(&BUFFER);
        data[AMOUNT].copy_from_slice(&amount.to_le_bytes());
        data[DELEGATE.start] = delegate_tag;
        data[STATE] = STATE_INITIALIZED;
        data
    }

    fn mint_data() -> [u8; 82] {
        let mut data = [0; 82];
        data[44] = DECIMALS;
        data[45] = 1;
        data
    }

    /// The buffer, its mint, and the account at `TOKEN_ACCOUNT`, as views over the buffers.
    struct Call {
        buffer: Buffer,
        mint: Buffer,
        token_account: Buffer,
    }

    impl Call {
        fn new(token_account: Buffer) -> Self {
            Self {
                buffer: account(BUFFER, SYSTEM, &[], 1_000_000_000),
                mint: account(MINT_ADDRESS, TOKEN_PROGRAM.0, &mint_data(), 1_000_000),
                token_account,
            }
        }

        fn views(&self) -> (AccountView, [AccountView; 2]) {
            // SAFETY: each buffer is initialized and outlives the views, which the test drops
            // first.
            unsafe { (self.buffer.view(), [self.mint.view(), self.token_account.view()]) }
        }

        fn run(&self, during: impl FnOnce(&Self), bound: FloatBound) -> Result<()> {
            let (buffer, accounts) = self.views();
            let float = OpenFloat::open(&buffer, &accounts)?;
            during(self);

            float.close(&buffer, &accounts, bound)
        }
    }

    fn is(result: Result<()>, error: PrivateEarnError) -> bool {
        result.err() == Some(error.into())
    }

    fn missing_account() -> Buffer {
        account(TOKEN_ACCOUNT, SYSTEM, &[], 0)
    }

    fn token_account(amount: u64) -> Buffer {
        account(TOKEN_ACCOUNT, TOKEN_PROGRAM.0, &token_data(amount, 0), 2_039_280)
    }

    fn becomes_token_account(call: &Call, amount: u64) {
        call.token_account.set_owner(TOKEN_PROGRAM.0);
        call.token_account.set_data_len(165);
        call.token_account.write_data(&token_data(amount, 0));
    }

    /// A spend withdraws to the buffer, and the inner intent deposits it into a vault whose share
    /// account the call creates. The shares count from zero, so the call fails.
    #[cfg(feature = "private")]
    #[test]
    fn a_token_account_that_the_call_creates_counts_from_zero() {
        let call = Call::new(missing_account());

        let created = call.run(|call| becomes_token_account(call, 100_000_000), FloatBound::AtMostOneGridStep);
        assert!(is(created, PrivateEarnError::FloatChanged));
    }

    #[cfg(feature = "private")]
    #[test]
    fn a_gain_of_one_grid_step_passes() {
        let call = Call::new(token_account(5));

        let gained =
            call.run(|call| call.token_account.write_data(&token_data(10_005, 0)), FloatBound::AtMostOneGridStep);
        assert!(gained.is_ok(), "{gained:?}");
    }

    #[test]
    fn a_new_token_account_may_gain_in_a_public_call() {
        let call = Call::new(missing_account());

        let created = call.run(|call| becomes_token_account(call, 100_000_000), FloatBound::NoDecrease);
        assert!(created.is_ok(), "{created:?}");
    }

    /// An empty token account that the buffer signs to close sends its rent elsewhere.
    #[test]
    fn a_token_account_that_leaves_the_buffer_fails() {
        let call = Call::new(token_account(0));

        let closed = call.run(
            |call| {
                call.token_account.set_owner(SYSTEM);
                call.token_account.set_data_len(0);
            },
            FloatBound::NoDecrease,
        );
        assert!(is(closed, PrivateEarnError::AccountLeftBuffer));
    }

    /// A delegate could take the float after the call, outside any check.
    #[test]
    fn a_new_delegate_fails() {
        let call = Call::new(token_account(7));

        let delegated = call.run(|call| call.token_account.write_data(&token_data(7, 1)), FloatBound::NoDecrease);
        assert!(is(delegated, PrivateEarnError::FloatAuthorityChanged));
    }

    #[test]
    fn a_created_token_account_with_a_delegate_fails() {
        let call = Call::new(missing_account());

        let created = call.run(
            |call| {
                becomes_token_account(call, 0);
                call.token_account.write_data(&token_data(0, 1));
            },
            FloatBound::NoDecrease,
        );
        assert!(is(created, PrivateEarnError::FloatAuthorityChanged));
    }

    /// The buffer signs a SOL deposit or a system transfer wherever a call names it, so its own
    /// lamports are a balance of the float.
    #[test]
    fn the_buffers_lamports_may_not_decrease() {
        let call = Call::new(token_account(7));

        let spent = call.run(|call| call.buffer.set_lamports(500_000_000), FloatBound::NoDecrease);
        assert!(is(spent, PrivateEarnError::FloatDecreased));
    }

    #[test]
    fn a_token_account_may_not_decrease() {
        let call = Call::new(token_account(7));

        let spent = call.run(|call| call.token_account.write_data(&token_data(6, 0)), FloatBound::NoDecrease);
        assert!(is(spent, PrivateEarnError::FloatDecreased));
    }
}
