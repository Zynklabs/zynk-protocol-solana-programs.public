use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hash;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TransferChecked};

use crate::*;

pub const MAX_PARTNER_ID_BYTES: usize = 128;
pub const MAX_SUFFIX_BYTES: usize = 128;

pub fn validate_partner_id(partner_id: &str) -> Result<()> {
    require!(
        !partner_id.is_empty() && partner_id.len() <= MAX_PARTNER_ID_BYTES,
        MantleError::InvalidPartnerId
    );
    Ok(())
}

pub fn validate_wallets(wallets: &[Pubkey]) -> Result<()> {
    require!(!wallets.is_empty(), MantleError::InvalidWalletList);
    let mut sorted: Vec<&Pubkey> = wallets.iter().collect();
    sorted.sort_unstable();
    require!(
        sorted.iter().all(|wallet| **wallet != Pubkey::default()),
        MantleError::InvalidWalletList
    );
    require!(
        sorted.windows(2).all(|pair| pair[0] != pair[1]),
        MantleError::InvalidWalletList
    );
    Ok(())
}

pub fn validate_suffixes(suffixes: &[String]) -> Result<()> {
    for suffix in suffixes {
        require!(suffix.len() <= MAX_SUFFIX_BYTES, MantleError::InvalidSuffix);
    }
    let mut sorted: Vec<&String> = suffixes.iter().collect();
    sorted.sort_unstable();
    require!(
        sorted.windows(2).all(|pair| pair[0] != pair[1]),
        MantleError::DuplicateSuffix
    );
    Ok(())
}

fn hashed(s: &str) -> [u8; 32] {
    let digest = hash(s.as_bytes()).to_bytes();
    let mut hex_string = String::with_capacity(64);
    for byte in digest.iter() {
        hex_string.push_str(&format!("{:02x}", byte));
    }
    let mut result = [0u8; 32];
    result.copy_from_slice(&hex_string.as_bytes()[..32]);
    result
}

pub fn core_partner_key(partner_id: &str, suffix: &str) -> [u8; 32] {
    hashed(&format!("{partner_id}{suffix}"))
}

pub fn core_pdv_address(partner_id: &str, suffix: &str) -> Pubkey {
    let derived_partner_key = core_partner_key(partner_id, suffix);
    Pubkey::find_program_address(
        &[
            zynk_core::PARTNER_DEPOSIT_VAULT_SEED,
            derived_partner_key.as_ref(),
        ],
        &zynk_core::ID,
    )
    .0
}

pub fn validate_token_program(program: &AccountInfo) -> Result<()> {
    require!(
        *program.key == anchor_spl::token::ID || *program.key == anchor_spl::token_2022::ID,
        zynk_core::CoreError::InvalidAccount
    );
    Ok(())
}

pub fn read_mint(info: &AccountInfo, token_program: &AccountInfo) -> Result<Mint> {
    validate_token_program(token_program)?;
    require_keys_eq!(
        *info.owner,
        *token_program.key,
        zynk_core::CoreError::InvalidAccount
    );
    let data = info.try_borrow_data()?;
    Mint::try_deserialize_unchecked(&mut &data[..])
        .map_err(|_| error!(zynk_core::CoreError::InvalidAccount))
}

pub fn read_token_account(info: &AccountInfo, token_program: &AccountInfo) -> Result<TokenAccount> {
    validate_token_program(token_program)?;
    require_keys_eq!(
        *info.owner,
        *token_program.key,
        zynk_core::CoreError::InvalidAccount
    );
    let data = info.try_borrow_data()?;
    TokenAccount::try_deserialize_unchecked(&mut &data[..])
        .map_err(|_| error!(zynk_core::CoreError::InvalidAccount))
}

pub fn transfer_with_mvault_signer<'info>(
    token_program: &AccountInfo<'info>,
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    mvault: &AccountInfo<'info>,
    decimals: u8,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let cpi_accounts = TransferChecked {
        from: source.clone(),
        to: destination.clone(),
        mint: mint.clone(),
        authority: mvault.clone(),
    };
    let cpi_ctx = CpiContext::new_with_signer(token_program.clone(), cpi_accounts, signer_seeds);
    token_interface::transfer_checked(cpi_ctx, amount, decimals)
}
