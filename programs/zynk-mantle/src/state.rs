use anchor_lang::prelude::*;

use crate::{
    SUFFIX_UPDATE_REQUEST_SEED, TIMELOCK_DURATION_UPDATE_REQUEST_SEED, WALLET_UPDATE_REQUEST_SEED,
};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub struct Obligation {
    /// Can be "" for alm PDVs and "::<xxx>" for other PDVs
    pub suffix: String,
    /// Raw base units of `mint`, not a USD or UI-scaled amount.
    pub delta: u64,
    pub mint: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum MvaultUpdate {
    WhitelistedWallets(Vec<Pubkey>),
    AllowedSuffixes(Vec<String>),
    TimelockDuration(i64),
}

impl MvaultUpdate {
    pub fn request_seed(&self) -> &'static [u8] {
        match self {
            Self::WhitelistedWallets(_) => WALLET_UPDATE_REQUEST_SEED,
            Self::AllowedSuffixes(_) => SUFFIX_UPDATE_REQUEST_SEED,
            Self::TimelockDuration(_) => TIMELOCK_DURATION_UPDATE_REQUEST_SEED,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum ExecutePlan {
    Manager {
        /// Outstanding amounts replacing stored deltas for the submitted suffix/mint pairs.
        obligations: Vec<Obligation>,
        merkle_root: [u8; 32],
    },
    Wallet {
        mints: Vec<Pubkey>,
    },
}

#[account]
pub struct Mvault {
    pub whitelisted_wallets: Vec<Pubkey>,
    pub allowed_suffixes: Vec<String>,
    /// Delay in seconds before a partner can execute against Core-whitelisted mints.
    pub timelock_duration: i64,
    pub last_executed_at: i64,
    pub last_merkle_root: [u8; 32],
    pub state: Vec<Obligation>,
}

impl Mvault {
    pub fn space_for(
        whitelisted_wallets: &[Pubkey],
        allowed_suffixes: &[String],
        state: &[Obligation],
    ) -> usize {
        8 + 4
            + whitelisted_wallets.len() * 32
            + 4
            + allowed_suffixes
                .iter()
                .map(|suffix| 4 + suffix.len())
                .sum::<usize>()
            + 8 // timelock_duration
            + 8 // last_executed_at
            + 32 // last_merkle_root
            + 4
            + state
                .iter()
                .map(|entry| 4 + entry.suffix.len() + 8 + 32)
                .sum::<usize>()
    }

    pub fn space_for_wallets(&self, wallets: &[Pubkey]) -> usize {
        Self::space_for(wallets, &self.allowed_suffixes, &self.state)
    }

    pub fn space_for_suffixes(&self, suffixes: &[String]) -> usize {
        Self::space_for(&self.whitelisted_wallets, suffixes, &self.state)
    }

    pub fn space_for_update(&self, update: &MvaultUpdate) -> usize {
        match update {
            MvaultUpdate::WhitelistedWallets(wallets) => self.space_for_wallets(wallets),
            MvaultUpdate::AllowedSuffixes(suffixes) => self.space_for_suffixes(suffixes),
            MvaultUpdate::TimelockDuration(_) => Self::space_for(
                &self.whitelisted_wallets,
                &self.allowed_suffixes,
                &self.state,
            ),
        }
    }

    pub fn space_for_plan(&self, plan: &ExecutePlan) -> usize {
        let mut possible_new_entries = Vec::new();
        if let ExecutePlan::Manager { obligations, .. } = plan {
            for obligation in obligations {
                if !self
                    .state
                    .iter()
                    .any(|entry| entry.suffix == obligation.suffix && entry.mint == obligation.mint)
                    && !possible_new_entries.iter().any(|entry: &Obligation| {
                        entry.suffix == obligation.suffix && entry.mint == obligation.mint
                    })
                {
                    possible_new_entries.push(Obligation {
                        suffix: obligation.suffix.clone(),
                        delta: 0,
                        mint: obligation.mint,
                    });
                }
            }
        }
        let mut state = self.state.clone();
        state.extend(possible_new_entries);
        Self::space_for(&self.whitelisted_wallets, &self.allowed_suffixes, &state)
    }
}

#[account]
pub struct Timelock {
    /// Earliest Unix timestamp at which the partner may execute against whitelisted mints.
    pub eta: i64,
    /// Partner wallet that scheduled the timelock.
    pub authority: Pubkey,
}

impl Timelock {
    pub const SPACE: usize = 8 + 8 + 32;
}

#[account]
pub struct Request {
    pub requested_by_admin: bool,
    pub update: MvaultUpdate,
}

impl Request {
    pub fn space_for_wallets(wallet_count: usize) -> usize {
        8 + 1 + 1 + 4 + wallet_count * 32
    }

    pub fn space_for_suffixes(suffixes: &[String]) -> usize {
        8 + 1
            + 1
            + 4
            + suffixes
                .iter()
                .map(|suffix| 4 + suffix.len())
                .sum::<usize>()
    }

    pub const fn space_for_timelock_duration() -> usize {
        8 + 1 + 1 + 8
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub struct SettledAmount {
    pub suffix: String,
    pub mint: Pubkey,
    /// Effective outstanding amount before transfers.
    pub obligation: u64,
    pub transferred: u64,
    pub remaining: u64,
}

#[event]
pub struct Executed {
    pub partner_id: String,
    pub merkle_root: [u8; 32],
    pub settlements: Vec<SettledAmount>,
    pub timestamp: i64,
}

#[event]
pub struct TimelockScheduled {
    pub eta: i64,
    pub authority: Pubkey,
}

#[event]
pub struct TimelockRevoked {
    pub authority: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum TransferKind {
    WalletWithdrawal,
    ManagerSurplus,
}

#[event]
pub struct FundsTransferred {
    pub partner_id: String,
    pub kind: TransferKind,
    pub mint: Pubkey,
    /// Net amount credited to the destination token account.
    pub amount: u64,
    pub authority: Pubkey,
    /// Destination token account address.
    pub recipient: Pubkey,
}

#[event]
pub struct UpdateRequested {
    pub request: Pubkey,
    pub requested_by_admin: bool,
    pub signer: Pubkey,
}

#[event]
pub struct UpdateRequestResolved {
    pub request: Pubkey,
    pub executed: bool,
    pub signer: Pubkey,
}
