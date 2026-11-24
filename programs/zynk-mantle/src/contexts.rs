use anchor_lang::prelude::*;
use zynk_core::program::ZynkCore;

use crate::*;

#[derive(Accounts)]
#[instruction(whitelisted_wallets: Vec<Pubkey>, allowed_suffixes: Vec<String>, timelock_duration: i64)]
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
pub struct RequestWalletUpdate<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        init,
        payer = authority,
        space = Request::space_for_wallets(wallets.len()),
        seeds = [REQUEST_SEED, WALLET_UPDATE_REQUEST_SEED],
        bump
    )]
    pub request: Account<'info, Request>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestTimelockDurationUpdate<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        init,
        payer = authority,
        space = Request::space_for_timelock_duration(),
        seeds = [REQUEST_SEED, TIMELOCK_DURATION_UPDATE_REQUEST_SEED],
        bump
    )]
    pub request: Account<'info, Request>,

    #[account(mut, constraint = authority.key() == config.admin @ zynk_core::CoreError::Unauthorized)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(suffixes: Vec<String>)]
pub struct RequestSuffixUpdate<'info> {
    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(
        init,
        payer = authority,
        space = Request::space_for_suffixes(&suffixes),
        seeds = [REQUEST_SEED, SUFFIX_UPDATE_REQUEST_SEED],
        bump
    )]
    pub request: Account<'info, Request>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResolveRequest<'info> {
    #[account(
        mut,
        seeds = [REQUEST_SEED, request.update.request_seed()],
        bump,
        close = authority
    )]
    pub request: Account<'info, Request>,

    #[account(
        mut,
        seeds = [MVAULT_SEED],
        bump,
        realloc = mvault.space_for_update(&request.update),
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

#[derive(Accounts)]
pub struct RevokeRequest<'info> {
    #[account(
        mut,
        seeds = [REQUEST_SEED, request.update.request_seed()],
        bump,
        close = admin
    )]
    pub request: Account<'info, Request>,

    #[account(seeds = [MVAULT_SEED], bump)]
    pub mvault: Account<'info, Mvault>,

    #[account(seeds = [zynk_core::CONFIG_SEED], seeds::program = ZynkCore::id(), bump)]
    pub config: Account<'info, zynk_core::Config>,

    #[account(mut, constraint = admin.key() == config.admin @ zynk_core::CoreError::Unauthorized)]
    pub admin: Signer<'info>,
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
