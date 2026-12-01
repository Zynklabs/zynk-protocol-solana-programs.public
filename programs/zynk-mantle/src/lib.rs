//! Zynk Mantle manages one partner mvault, its allowed destinations, and the
//! pending amount state for each suffix and mint.
use anchor_lang::prelude::*;

mod constants;
mod contexts;
mod error;
mod instructions;
mod state;
mod utils;

pub use constants::*;
pub use contexts::*;
pub use error::*;
pub use state::*;
pub use utils::*;

declare_id!("DJNXQqtT7yPCc3CoU4frBiecCxwdM7Yzw1K5HQSZof6m");

#[program]
pub mod zynk_mantle {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        admin: Pubkey,
        whitelisted_wallets: Vec<Pubkey>,
        allowed_suffixes: Vec<String>,
        timelock_duration: i64,
    ) -> Result<()> {
        instructions::initialize::initialize(
            ctx,
            admin,
            whitelisted_wallets,
            allowed_suffixes,
            timelock_duration,
        )
    }

    pub fn request_timelock(ctx: Context<Schedule>) -> Result<()> {
        instructions::timelock::schedule(ctx)
    }

    pub fn revoke_timelock(ctx: Context<RevokeTimelock>) -> Result<()> {
        instructions::timelock::revoke(ctx)
    }

    pub fn update_whitelisted_wallets(
        ctx: Context<UpdateWhitelistedWallets>,
        wallets: Vec<Pubkey>,
    ) -> Result<()> {
        instructions::config::update_whitelisted_wallets(ctx, wallets)
    }

    pub fn update_allowed_suffixes(
        ctx: Context<UpdateAllowedSuffixes>,
        suffixes: Vec<String>,
    ) -> Result<()> {
        instructions::config::update_allowed_suffixes(ctx, suffixes)
    }

    pub fn update_timelock_duration(
        ctx: Context<UpdateTimelockDuration>,
        timelock_duration: i64,
    ) -> Result<()> {
        instructions::config::update_timelock_duration(ctx, timelock_duration)
    }

    pub fn request_admin_change(ctx: Context<RequestAdminChange>, new_admin: Pubkey) -> Result<()> {
        instructions::config::request_admin_change(ctx, new_admin)
    }

    pub fn acknowledge_admin_change(ctx: Context<AcknowledgeAdminChange>) -> Result<()> {
        instructions::config::acknowledge_admin_change(ctx)
    }

    pub fn execute_admin_change(ctx: Context<ExecuteAdminChange>) -> Result<()> {
        instructions::config::execute_admin_change(ctx)
    }

    pub fn cancel_admin_change(ctx: Context<CancelAdminChange>) -> Result<()> {
        instructions::config::cancel_admin_change(ctx)
    }

    pub fn execute<'info>(
        ctx: Context<'_, '_, '_, 'info, Execute<'info>>,
        plan: ExecutePlan,
    ) -> Result<()> {
        instructions::execute::execute(ctx, plan)
    }
}
