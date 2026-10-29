use anchor_lang::prelude::*;

use crate::*;

pub(crate) fn initialize(
    ctx: Context<Initialize>,
    whitelisted_wallets: Vec<Pubkey>,
    allowed_suffixes: Vec<String>,
) -> Result<()> {
    validate_partner_id(PARTNER_ID)?;
    validate_wallets(&whitelisted_wallets)?;
    validate_suffixes(&allowed_suffixes)?;

    let mvault = &mut ctx.accounts.mvault;
    mvault.whitelisted_wallets = whitelisted_wallets;
    mvault.allowed_suffixes = allowed_suffixes;
    mvault.last_executed_at = 0;
    mvault.last_merkle_root = [0; 32];
    mvault.state = Vec::new();
    Ok(())
}
