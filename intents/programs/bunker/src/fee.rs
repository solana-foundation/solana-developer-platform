//! The fee clause binds the amount, mint and recipient. Payment follows the checked intent.

use core::num::NonZeroU64;

use anchor_lang::prelude::*;
use pinocchio::cpi::{invoke_signed_with_slice, Seed, Signer};
use pinocchio::instruction::{InstructionAccount, InstructionView};
use sdp_intents_bunker_text::RelayFee;

use crate::BunkerError;

const SYSTEM: Address = Address::new_from_array([0; 32]);
const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const TOKEN_MINT: core::ops::Range<usize> = 0..32;
const TOKEN_OWNER: core::ops::Range<usize> = 32..64;
const TOKEN_AMOUNT: core::ops::Range<usize> = 64..72;
const MINT_DECIMALS: usize = 44;

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct RelayFeeArgs {
    pub amount: u64,
    pub mint: Address,
    pub recipient: Address,
}

enum FeeAsset<'a> {
    Sol,
    Token { source: &'a AccountView, destination: &'a AccountView, program: &'a AccountView },
}

pub(crate) struct RelayPayment<'a> {
    terms: RelayFee,
    mint: &'a AccountView,
    recipient: &'a AccountView,
    asset: FeeAsset<'a>,
    intent_accounts: &'a [AccountView],
}

impl<'a> RelayPayment<'a> {
    // The asset selects the remaining-account layout. Anchor checks the common accounts first.
    pub(crate) fn parse(
        args: &RelayFeeArgs,
        mint: &'a AccountView,
        recipient: &'a AccountView,
        remaining: &'a [AccountView],
    ) -> Result<Self> {
        let amount = NonZeroU64::new(args.amount).ok_or(BunkerError::BadData)?;
        let terms = RelayFee {
            amount,
            mint: sdp_intents_spec::Address(args.mint.to_bytes()),
            recipient: sdp_intents_spec::Address(args.recipient.to_bytes()),
        };

        if args.mint == SYSTEM {
            return Ok(Self { terms, mint, recipient, asset: FeeAsset::Sol, intent_accounts: remaining });
        }

        let [source, destination, program, intent_accounts @ ..] = remaining else {
            return Err(BunkerError::WrongAccount.into());
        };

        require!(*program.address() == TOKEN || *program.address() == TOKEN_2022, BunkerError::WrongAccount);
        require!(mint.owner() == program.address(), BunkerError::WrongAccount);
        require!(source.address() != destination.address(), BunkerError::WrongAccount);

        Ok(Self { terms, mint, recipient, asset: FeeAsset::Token { source, destination, program }, intent_accounts })
    }

    pub(crate) fn terms(&self) -> RelayFee {
        self.terms
    }
    pub(crate) fn intent_accounts(&self) -> &[AccountView] {
        self.intent_accounts
    }

    pub(crate) fn pay(self, vault: &AccountView, seeds: &[&[u8]; 3]) -> Result<()> {
        let signer_seeds = seeds.map(Seed::from);
        let signer = Signer::from(signer_seeds.as_slice());

        match self.asset {
            FeeAsset::Sol => self.pay_sol(vault, signer),
            FeeAsset::Token { source, destination, program } => {
                self.pay_token(vault, source, destination, program, signer)
            }
        }
    }

    fn pay_sol(&self, vault: &AccountView, signer: Signer<'_, '_>) -> Result<()> {
        let metas = [
            InstructionAccount::new(vault.address(), true, true),
            InstructionAccount::new(self.recipient.address(), true, false),
        ];
        let mut data = [0; 12];
        let (tag, amount) = data.split_at_mut(4);
        tag.copy_from_slice(&2u32.to_le_bytes());
        amount.copy_from_slice(&self.terms.amount.get().to_le_bytes());
        let instruction = InstructionView { program_id: &SYSTEM, accounts: &metas, data: &data };

        invoke_signed_with_slice(&instruction, &[*vault, *self.recipient], &[signer])
    }

    fn pay_token(
        &self,
        vault: &AccountView,
        source: &AccountView,
        destination: &AccountView,
        program: &AccountView,
        signer: Signer<'_, '_>,
    ) -> Result<()> {
        // The intent can change token accounts. Check the payment accounts after that CPI.
        token_account(source, self.mint.address(), vault.address(), program.address())?;
        token_account(destination, self.mint.address(), self.recipient.address(), program.address())?;
        let before = token_amount(destination)?;
        let decimals = *self.mint.try_borrow()?.get(MINT_DECIMALS).ok_or(BunkerError::BadData)?;
        let metas = [
            InstructionAccount::new(source.address(), true, false),
            InstructionAccount::new(self.mint.address(), false, false),
            InstructionAccount::new(destination.address(), true, false),
            InstructionAccount::new(vault.address(), false, true),
        ];
        let mut data = [0; 10];
        let (tag, rest) = data.split_at_mut(1);
        let (amount, scale) = rest.split_at_mut(8);
        tag.copy_from_slice(&[12]);
        amount.copy_from_slice(&self.terms.amount.get().to_le_bytes());
        scale.copy_from_slice(&[decimals]);
        let instruction = InstructionView { program_id: program.address(), accounts: &metas, data: &data };
        invoke_signed_with_slice(&instruction, &[*source, *self.mint, *destination, *vault], &[signer])?;

        require!(
            token_amount(destination)?.checked_sub(before) == Some(self.terms.amount.get()),
            BunkerError::WrongAccount
        );
        Ok(())
    }
}

fn token_account(view: &AccountView, mint: &Address, owner: &Address, program: &Address) -> Result<()> {
    require!(view.owner() == program, BunkerError::WrongAccount);
    let data = view.try_borrow()?;
    require!(data.len() >= 165, BunkerError::BadData);
    require!(data.get(TOKEN_MINT) == Some(mint.as_ref()), BunkerError::WrongAccount);
    require!(data.get(TOKEN_OWNER) == Some(owner.as_ref()), BunkerError::WrongAccount);

    Ok(())
}

fn token_amount(view: &AccountView) -> Result<u64> {
    let data = view.try_borrow()?;
    let bytes = data.get(TOKEN_AMOUNT).and_then(|bytes| bytes.try_into().ok()).ok_or(BunkerError::BadData)?;

    Ok(u64::from_le_bytes(bytes))
}
