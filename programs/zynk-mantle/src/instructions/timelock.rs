use anchor_lang::prelude::*;

use crate::*;

pub(crate) fn schedule(ctx: Context<Schedule>) -> Result<()> {
    let authority = ctx.accounts.authority.key();
    require!(
        ctx.accounts.mvault.whitelisted_wallets.contains(&authority),
        zynk_core::CoreError::Unauthorized
    );

    let now = Clock::get()?.unix_timestamp;
    let eta = now
        .checked_add(ctx.accounts.mvault.timelock_duration)
        .ok_or(ProgramError::ArithmeticOverflow)?;

    ctx.accounts.timelock.eta = eta;
    ctx.accounts.timelock.authority = authority;

    emit!(TimelockScheduled { eta, authority });
    Ok(())
}

pub(crate) fn revoke(ctx: Context<RevokeTimelock>) -> Result<()> {
    let authority = ctx.accounts.authority.key();
    let is_manager = authority == ctx.accounts.config.manager;
    let is_wallet = ctx.accounts.mvault.whitelisted_wallets.contains(&authority);
    require!(is_manager || is_wallet, zynk_core::CoreError::Unauthorized);

    emit!(TimelockRevoked { authority });
    Ok(())
}
