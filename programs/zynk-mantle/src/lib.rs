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
        whitelisted_wallets: Vec<Pubkey>,
        allowed_suffixes: Vec<String>,
        timelock_duration: i64,
    ) -> Result<()> {
        instructions::initialize::initialize(
            ctx,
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
        ctx: Context<RequestWalletUpdate>,
        wallets: Vec<Pubkey>,
    ) -> Result<()> {
        instructions::requests::update_whitelisted_wallets(ctx, wallets)
    }

    pub fn update_allowed_suffixes(
        ctx: Context<RequestSuffixUpdate>,
        suffixes: Vec<String>,
    ) -> Result<()> {
        instructions::requests::update_allowed_suffixes(ctx, suffixes)
    }

    pub fn update_timelock_duration(
        ctx: Context<RequestTimelockDurationUpdate>,
        timelock_duration: i64,
    ) -> Result<()> {
        instructions::requests::update_timelock_duration(ctx, timelock_duration)
    }

    /// Resolves a request only when `expected_request_hash` matches its current serialized contents.
    /// The hash is SHA-256 of `REQUEST_HASH_DOMAIN` followed by the raw request account data.
    pub fn resolve_request(
        ctx: Context<ResolveRequest>,
        expected_request_hash: [u8; 32],
    ) -> Result<()> {
        instructions::requests::resolve_request(ctx, expected_request_hash)
    }

    pub fn revoke_request(ctx: Context<RevokeRequest>) -> Result<()> {
        instructions::requests::revoke_request(ctx)
    }

    pub fn execute<'info>(
        ctx: Context<'_, '_, '_, 'info, Execute<'info>>,
        plan: ExecutePlan,
    ) -> Result<()> {
        instructions::execute::execute(ctx, plan)
    }
}
