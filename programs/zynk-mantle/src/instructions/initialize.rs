use anchor_lang::prelude::*;

use crate::*;

pub(crate) fn initialize(
    ctx: Context<Initialize>,
    admin: Pubkey,
    whitelisted_wallets: Vec<Pubkey>,
    allowed_suffixes: Vec<String>,
    timelock_duration: i64,
) -> Result<()> {
    validate_partner_id(PARTNER_ID)?;
    require!(admin != Pubkey::default(), MantleError::InvalidAdmin);
    validate_wallets(&whitelisted_wallets)?;
    validate_suffixes(&allowed_suffixes)?;
    require!(timelock_duration >= 0, MantleError::InvalidTimelockDuration);

    let mvault = &mut ctx.accounts.mvault;
    mvault.admin = admin;
    mvault.whitelisted_wallets = whitelisted_wallets;
    mvault.allowed_suffixes = allowed_suffixes;
    mvault.timelock_duration = timelock_duration;
    mvault.last_executed_at = 0;
    mvault.last_merkle_root = [0; 32];
    mvault.state = Vec::new();
    Ok(())
}
