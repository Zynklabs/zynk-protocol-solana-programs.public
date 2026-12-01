use anchor_lang::prelude::*;

use crate::*;

pub(crate) fn update_whitelisted_wallets(
    ctx: Context<UpdateWhitelistedWallets>,
    wallets: Vec<Pubkey>,
) -> Result<()> {
    validate_wallets(&wallets)?;

    let authority = ctx.accounts.admin.key();
    let previous_wallets = ctx.accounts.mvault.whitelisted_wallets.clone();
    ctx.accounts.mvault.whitelisted_wallets = wallets;
    emit!(WhitelistedWalletsUpdated {
        authority,
        previous_wallets,
        new_wallets: ctx.accounts.mvault.whitelisted_wallets.clone(),
    });
    Ok(())
}

pub(crate) fn update_allowed_suffixes(
    ctx: Context<UpdateAllowedSuffixes>,
    suffixes: Vec<String>,
) -> Result<()> {
    validate_suffixes(&suffixes)?;

    let authority = ctx.accounts.admin.key();
    let previous_suffixes = ctx.accounts.mvault.allowed_suffixes.clone();
    ctx.accounts.mvault.allowed_suffixes = suffixes;
    emit!(AllowedSuffixesUpdated {
        authority,
        previous_suffixes,
        new_suffixes: ctx.accounts.mvault.allowed_suffixes.clone(),
    });
    Ok(())
}

pub(crate) fn update_timelock_duration(
    ctx: Context<UpdateTimelockDuration>,
    timelock_duration: i64,
) -> Result<()> {
    require!(timelock_duration >= 0, MantleError::InvalidTimelockDuration);

    let authority = ctx.accounts.admin.key();
    let previous_duration = ctx.accounts.mvault.timelock_duration;
    ctx.accounts.mvault.timelock_duration = timelock_duration;
    emit!(TimelockDurationUpdated {
        authority,
        previous_duration,
        new_duration: timelock_duration,
    });
    Ok(())
}

pub(crate) fn request_admin_change(
    ctx: Context<RequestAdminChange>,
    new_admin: Pubkey,
) -> Result<()> {
    require!(new_admin != Pubkey::default(), MantleError::InvalidAdmin);

    let req_by = ctx.accounts.authority.key();
    let previous_admin = ctx.accounts.mvault.admin;
    let eta = Clock::get()?
        .unix_timestamp
        .checked_add(ADMIN_CHANGE_TIMELOCK_SECONDS)
        .ok_or(anchor_lang::solana_program::program_error::ProgramError::ArithmeticOverflow)?;

    let request = &mut ctx.accounts.admin_change_request;
    request.new_admin = new_admin;
    request.eta = eta;
    request.req_by = req_by;
    request.ack_by = None;

    emit!(AdminChangeRequested {
        request: request.key(),
        previous_admin,
        new_admin,
        req_by,
        eta,
    });
    Ok(())
}

pub(crate) fn acknowledge_admin_change(ctx: Context<AcknowledgeAdminChange>) -> Result<()> {
    let authority = ctx.accounts.authority.key();
    let request = &mut ctx.accounts.admin_change_request;

    require!(
        request.req_by != authority,
        zynk_core::CoreError::Unauthorized
    );
    require!(
        request.ack_by.is_none(),
        MantleError::AdminChangeAlreadyAcknowledged
    );

    request.ack_by = Some(authority);
    emit!(AdminChangeAcknowledged {
        request: request.key(),
        authority,
    });
    Ok(())
}

pub(crate) fn cancel_admin_change(ctx: Context<CancelAdminChange>) -> Result<()> {
    let request = &ctx.accounts.admin_change_request;
    let request_key = request.key();
    let previous_admin = ctx.accounts.mvault.admin;
    let new_admin = request.new_admin;
    let authority = ctx.accounts.authority.key();

    emit!(AdminChangeCancelled {
        request: request_key,
        previous_admin,
        new_admin,
        authority,
    });
    Ok(())
}

pub(crate) fn execute_admin_change(ctx: Context<ExecuteAdminChange>) -> Result<()> {
    let authority = ctx.accounts.authority.key();
    let request = &ctx.accounts.admin_change_request;

    require!(
        request.req_by != authority,
        zynk_core::CoreError::Unauthorized
    );
    require!(
        request.ack_by != Some(authority),
        zynk_core::CoreError::Unauthorized
    );
    require!(
        Clock::get()?.unix_timestamp >= request.eta || request.ack_by.is_some(),
        MantleError::AdminChangeNotReady
    );

    let request_key = request.key();
    let new_admin = request.new_admin;
    let ack_by = request.ack_by;
    let previous_admin = ctx.accounts.mvault.admin;
    ctx.accounts.mvault.admin = new_admin;

    emit!(AdminChangeExecuted {
        request: request_key,
        previous_admin,
        new_admin,
        executor: authority,
        ack_by,
        timestamp: Clock::get()?.unix_timestamp,
    });
    Ok(())
}
