use anchor_lang::prelude::*;

use crate::*;

pub(crate) fn update_whitelisted_wallets(
    ctx: Context<RequestWalletUpdate>,
    wallets: Vec<Pubkey>,
) -> Result<()> {
    validate_wallets(&wallets)?;
    let requested_by_admin = authorize_requester(
        &ctx.accounts.mvault,
        &ctx.accounts.config,
        &ctx.accounts.authority,
    )?;

    let request_key = ctx.accounts.request.key();
    ctx.accounts.request.requested_by_admin = requested_by_admin;
    ctx.accounts.request.update = MvaultUpdate::WhitelistedWallets(wallets);
    emit!(UpdateRequested {
        request: request_key,
        requested_by_admin,
        signer: ctx.accounts.authority.key(),
    });
    Ok(())
}

pub(crate) fn update_allowed_suffixes(
    ctx: Context<RequestSuffixUpdate>,
    suffixes: Vec<String>,
) -> Result<()> {
    validate_suffixes(&suffixes)?;
    let requested_by_admin = authorize_requester(
        &ctx.accounts.mvault,
        &ctx.accounts.config,
        &ctx.accounts.authority,
    )?;

    let request_key = ctx.accounts.request.key();
    ctx.accounts.request.requested_by_admin = requested_by_admin;
    ctx.accounts.request.update = MvaultUpdate::AllowedSuffixes(suffixes);
    emit!(UpdateRequested {
        request: request_key,
        requested_by_admin,
        signer: ctx.accounts.authority.key(),
    });
    Ok(())
}

pub(crate) fn update_timelock_duration(
    ctx: Context<RequestTimelockDurationUpdate>,
    timelock_duration: i64,
) -> Result<()> {
    require!(timelock_duration >= 0, MantleError::InvalidTimelockDuration);
    let request_key = ctx.accounts.request.key();
    ctx.accounts.request.requested_by_admin = true;
    ctx.accounts.request.update = MvaultUpdate::TimelockDuration(timelock_duration);
    emit!(UpdateRequested {
        request: request_key,
        requested_by_admin: true,
        signer: ctx.accounts.authority.key(),
    });
    Ok(())
}

pub(crate) fn resolve_request(
    ctx: Context<ResolveRequest>,
    expected_request_hash: [u8; 32],
) -> Result<()> {
    let actual_request_hash = {
        let request_info = ctx.accounts.request.to_account_info();
        let request_data = request_info.try_borrow_data()?;
        anchor_lang::solana_program::hash::hashv(&[REQUEST_HASH_DOMAIN, &request_data[..]])
            .to_bytes()
    };
    require!(
        actual_request_hash == expected_request_hash,
        MantleError::RequestHashMismatch
    );

    let authority = ctx.accounts.authority.key();
    let is_admin = authority == ctx.accounts.config.admin;
    let is_wallet = ctx.accounts.mvault.whitelisted_wallets.contains(&authority);
    if ctx.accounts.request.requested_by_admin {
        require!(is_wallet && !is_admin, zynk_core::CoreError::Unauthorized);
    } else {
        require!(is_admin, zynk_core::CoreError::Unauthorized);
    }

    match &ctx.accounts.request.update {
        MvaultUpdate::WhitelistedWallets(wallets) => {
            validate_wallets(wallets)?;
            ctx.accounts.mvault.whitelisted_wallets = wallets.clone();
        }
        MvaultUpdate::AllowedSuffixes(suffixes) => {
            validate_suffixes(suffixes)?;
            ctx.accounts.mvault.allowed_suffixes = suffixes.clone();
        }
        MvaultUpdate::TimelockDuration(timelock_duration) => {
            require!(
                *timelock_duration >= 0,
                MantleError::InvalidTimelockDuration
            );
            ctx.accounts.mvault.timelock_duration = *timelock_duration;
        }
    }

    emit!(UpdateRequestResolved {
        request: ctx.accounts.request.key(),
        executed: true,
        signer: authority,
    });
    Ok(())
}

pub(crate) fn revoke_request(ctx: Context<RevokeRequest>) -> Result<()> {
    emit!(UpdateRequestResolved {
        request: ctx.accounts.request.key(),
        executed: false,
        signer: ctx.accounts.admin.key(),
    });
    Ok(())
}

fn authorize_requester(
    mvault: &Mvault,
    config: &zynk_core::Config,
    authority: &Signer,
) -> Result<bool> {
    let key = authority.key();
    let is_admin = key == config.admin;
    let is_wallet = mvault.whitelisted_wallets.contains(&key);
    require!(is_admin || is_wallet, zynk_core::CoreError::Unauthorized);
    Ok(is_admin)
}
