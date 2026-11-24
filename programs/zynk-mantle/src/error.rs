use anchor_lang::prelude::*;

#[error_code]
pub enum MantleError {
    #[msg("Partner identifier must not be empty or too long")]
    InvalidPartnerId,
    #[msg("Suffix must not be empty or too long")]
    InvalidSuffix,
    #[msg("Wallet list must not contain duplicates or the zero address")]
    InvalidWalletList,
    #[msg("Suffix list must not contain duplicates")]
    DuplicateSuffix,

    #[msg("Suffix is not allowed")]
    SuffixNotAllowed,
    #[msg("Duplicate suffix and mint entry")]
    DuplicateEntry,
    #[msg("Duplicate mint")]
    DuplicateMint,
    #[msg("Partner execution timelock duration must not be negative")]
    InvalidTimelockDuration,
    #[msg("Incorrect number or ordering of remaining accounts")]
    InvalidRemainingAccounts,
    #[msg("Surplus recipient is not a whitelisted wallet")]
    InvalidSurplusRecipient,
    #[msg("No timelock has been scheduled")]
    TimelockNotScheduled,
    #[msg("Request contents do not match the expected hash")]
    RequestHashMismatch,
    #[msg("Merkle root must differ from the previous manager execution")]
    DuplicateMerkleRoot,
}
