use anchor_lang::prelude::*;
use zynk_core::program::ZynkCore;

use crate::*;

#[derive(Accounts)]
#[instruction(
    admin: Pubkey,
    whitelisted_wallets: Vec<Pubkey>,
    allowed_suffixes: Vec<String>,
    timelock_duration: i64
)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = manager,
        space = Mvault::space_for(&whitelisted_wallets, &allowed_suffixes, &[]),
        seeds = [MVAULT_SEED],
        bump
    )]
    pub mvault: Account<'info, Mvault>,

    #[account(
        seeds = [zynk_core::CONFIG_SEED],
        seeds::program = ZynkCore::id(),
        bump
    )]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut, constraint = manager.key() == config.manager @ zynk_core::CoreError::Unauthorized)]
    pub manager: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Schedule<'info> {
    #[account(
        init_if_needed,
        payer = authority,
        space = Timelock::SPACE,
        seeds = [TIMELOCK_SEED],
        bump
    )]
    pub timelock: Account<'info, Timelock>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokeTimelock<'info> {
    #[account(
        mut,
        seeds = [TIMELOCK_SEED],
        bump,
        close = authority
    )]
    pub timelock: Account<'info, Timelock>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut)]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(wallets: Vec<Pubkey>)]
pub struct UpdateWhitelistedWallets<'info> {
    #[account(
        mut,
        seeds = [MVAULT_SEED],
        bump,
        realloc = mvault
            .space_for_wallets(&wallets)
            .max(mvault.to_account_info().data_len()),
        realloc::payer = admin,
        realloc::zero = false
    )]
    pub mvault: Account<'info, Mvault>,

    #[account(mut, constraint = admin.key() == mvault.admin @ zynk_core::CoreError::Unauthorized)]
    pub admin: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(suffixes: Vec<String>)]
pub struct UpdateAllowedSuffixes<'info> {
    #[account(
        mut,
        seeds = [MVAULT_SEED],
        bump,
        realloc = mvault
            .space_for_suffixes(&suffixes)
            .max(mvault.to_account_info().data_len()),
        realloc::payer = admin,
        realloc::zero = false
    )]
    pub mvault: Account<'info, Mvault>,

    #[account(mut, constraint = admin.key() == mvault.admin @ zynk_core::CoreError::Unauthorized)]
    pub admin: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateTimelockDuration<'info> {
    #[account(mut, seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(constraint = admin.key() == mvault.admin @ zynk_core::CoreError::Unauthorized)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(new_admin: Pubkey)]
pub struct RequestAdminChange<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        init,
        payer = authority,
        space = AdminChangeRequest::SPACE,
        seeds = [ADMIN_CHANGE_REQUEST_SEED],
        bump
    )]
    pub admin_change_request: Account<'info, AdminChangeRequest>,

    #[account(
        mut,
        constraint = authority.key() == config.manager || authority.key() == mvault.admin
            @ zynk_core::CoreError::Unauthorized
    )]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AcknowledgeAdminChange<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut, seeds = [ADMIN_CHANGE_REQUEST_SEED], bump)]
    pub admin_change_request: Account<'info, AdminChangeRequest>,

    #[account(
        constraint = authority.key() == config.admin || authority.key() == config.guardian
            @ zynk_core::CoreError::Unauthorized
    )]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct ExecuteAdminChange<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut, seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        mut,
        seeds = [ADMIN_CHANGE_REQUEST_SEED],
        bump,
        close = authority
    )]
    pub admin_change_request: Account<'info, AdminChangeRequest>,

    #[account(
        mut,
        constraint = authority.key() == mvault.admin || authority.key() == config.admin
            @ zynk_core::CoreError::Unauthorized
    )]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct CancelAdminChange<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        mut,
        seeds = [ADMIN_CHANGE_REQUEST_SEED],
        bump,
        close = authority
    )]
    pub admin_change_request: Account<'info, AdminChangeRequest>,

    #[account(
        mut,
        constraint = authority.key() == config.admin || authority.key() == mvault.admin
            @ zynk_core::CoreError::Unauthorized
    )]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(plan: ExecutePlan)]
pub struct Execute<'info> {
    #[account(
        mut,
        seeds = [MVAULT_SEED],
        bump,
        realloc = mvault
            .to_account_info()
            .data_len()
            .max(mvault.space_for_plan(&plan)),
        realloc::payer = authority,
        realloc::zero = false
    )]
    pub mvault: Account<'info, Mvault>,

    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}
