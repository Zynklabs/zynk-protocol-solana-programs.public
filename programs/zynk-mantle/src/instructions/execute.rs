use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_error::ProgramError;

use crate::*;

struct WorkEntry {
    suffix: String,
    mint: Pubkey,
    obligation: u64,
    original_obligation: Option<u64>,
    transferred: u64,
}

struct MintAccounts<'info> {
    mint: AccountInfo<'info>,
    source: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    recipient: AccountInfo<'info>,
    decimals: u8,
    available: u64,
    recipient_amount: u64,
}

pub(crate) fn execute<'info>(
    ctx: Context<'_, '_, '_, 'info, Execute<'info>>,
    plan: ExecutePlan,
) -> Result<()> {
    match plan {
        ExecutePlan::Manager {
            obligations,
            merkle_root,
        } => execute_as_manager(ctx, obligations, merkle_root),
        ExecutePlan::Wallet { mints } => execute_as_partner(ctx, mints),
    }
}

fn execute_as_manager<'info>(
    ctx: Context<'_, '_, '_, 'info, Execute<'info>>,
    obligations: Vec<Obligation>,
    merkle_root: [u8; 32],
) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.authority.key(),
        ctx.accounts.config.manager,
        zynk_core::CoreError::Unauthorized
    );
    require!(
        merkle_root != ctx.accounts.mvault.last_merkle_root,
        MantleError::DuplicateMerkleRoot
    );

    let (timelock_account, remaining_accounts) = ctx
        .remaining_accounts
        .split_first()
        .ok_or(MantleError::InvalidRemainingAccounts)?;
    let (expected_timelock, _) = Pubkey::find_program_address(&[TIMELOCK_SEED], ctx.program_id);
    require_keys_eq!(
        *timelock_account.key,
        expected_timelock,
        zynk_core::CoreError::InvalidAccount
    );
    require!(
        timelock_account.is_writable,
        zynk_core::CoreError::InvalidAccount
    );
    let timelock_scheduled = if timelock_account.owner == ctx.program_id {
        let data = timelock_account.try_borrow_data()?;
        Timelock::try_deserialize(&mut &data[..])?;
        true
    } else {
        require_keys_eq!(
            *timelock_account.owner,
            anchor_lang::system_program::ID,
            zynk_core::CoreError::InvalidAccount
        );
        require!(
            timelock_account.data_is_empty(),
            zynk_core::CoreError::InvalidAccount
        );
        false
    };

    let mvault = &ctx.accounts.mvault;
    let mut work: Vec<WorkEntry> = mvault
        .state
        .iter()
        .map(|entry| WorkEntry {
            suffix: entry.suffix.clone(),
            mint: entry.mint,
            obligation: entry.delta,
            original_obligation: Some(entry.delta),
            transferred: 0,
        })
        .collect();

    let mut seen_obligations: Vec<(String, Pubkey)> = Vec::new();
    for obligation in obligations {
        let existing = work
            .iter()
            .position(|entry| entry.suffix == obligation.suffix && entry.mint == obligation.mint);
        let suffix_is_allowed = mvault.allowed_suffixes.contains(&obligation.suffix);
        // A delisted suffix can only be referenced to clear an existing obligation.
        require!(
            suffix_is_allowed || (obligation.delta == 0 && existing.is_some()),
            MantleError::SuffixNotAllowed
        );
        require!(
            !seen_obligations
                .iter()
                .any(|(suffix, mint)| suffix == &obligation.suffix && *mint == obligation.mint),
            MantleError::DuplicateEntry
        );
        seen_obligations.push((obligation.suffix.clone(), obligation.mint));
        let mint_is_whitelisted = ctx
            .accounts
            .config
            .whitelisted_token_mints
            .contains(&obligation.mint);
        if let Some(index) = existing {
            if mint_is_whitelisted || !suffix_is_allowed {
                work[index].obligation = obligation.delta;
            }
        } else {
            require!(mint_is_whitelisted, zynk_core::CoreError::InvalidTokenMint);
            work.push(WorkEntry {
                suffix: obligation.suffix,
                mint: obligation.mint,
                obligation: obligation.delta,
                original_obligation: None,
                transferred: 0,
            });
        }
    }

    let mut settlement_indexes = Vec::new();
    let mut mint_keys = Vec::new();
    for (index, entry) in work.iter().enumerate() {
        if !ctx
            .accounts
            .config
            .whitelisted_token_mints
            .contains(&entry.mint)
        {
            continue;
        }
        settlement_indexes.push(index);
        if !mint_keys.contains(&entry.mint) {
            mint_keys.push(entry.mint);
        }
    }

    let expected_accounts = mint_keys
        .len()
        .checked_mul(4)
        .and_then(|value| value.checked_add(settlement_indexes.len()))
        .ok_or(ProgramError::ArithmeticOverflow)?;
    require!(
        remaining_accounts.len() == expected_accounts,
        MantleError::InvalidRemainingAccounts
    );

    let mut mint_accounts = Vec::with_capacity(mint_keys.len());
    for (index, mint_key) in mint_keys.iter().enumerate() {
        let base = index * 4;
        let mint_info = remaining_accounts[base].clone();
        let source_info = remaining_accounts[base + 1].clone();
        let token_program = remaining_accounts[base + 2].clone();
        let recipient_info = remaining_accounts[base + 3].clone();
        require_keys_eq!(*mint_info.key, *mint_key, zynk_core::CoreError::InvalidAccount);

        let mint = read_mint(&mint_info, &token_program)?;
        let source = read_token_account(&source_info, &token_program)?;
        require_keys_eq!(
            source.owner,
            ctx.accounts.mvault.key(),
            zynk_core::CoreError::InvalidAccount
        );
        require_keys_eq!(source.mint, *mint_key, zynk_core::CoreError::InvalidAccount);

        let recipient_amount = if recipient_info.key != source_info.key {
            let recipient = read_token_account(&recipient_info, &token_program)?;
            require_keys_eq!(recipient.mint, *mint_key, zynk_core::CoreError::InvalidAccount);
            require!(
                ctx.accounts
                    .mvault
                    .whitelisted_wallets
                    .contains(&recipient.owner),
                MantleError::InvalidSurplusRecipient
            );
            recipient.amount
        } else {
            0
        };

        mint_accounts.push(MintAccounts {
            mint: mint_info,
            source: source_info,
            token_program,
            recipient: recipient_info,
            decimals: mint.decimals,
            available: source.amount,
            recipient_amount,
        });
    }

    let destinations_start = mint_keys.len() * 4;
    let mut destination_accounts = Vec::with_capacity(settlement_indexes.len());
    for (destination_index, work_index) in settlement_indexes.iter().enumerate() {
        let entry = &work[*work_index];
        let mint_index = mint_keys
            .iter()
            .position(|mint| *mint == entry.mint)
            .ok_or(MantleError::InvalidRemainingAccounts)?;
        let mint_group = &mint_accounts[mint_index];
        let destination = remaining_accounts[destinations_start + destination_index].clone();
        let token_account = read_token_account(&destination, &mint_group.token_program)?;
        require_keys_eq!(
            token_account.mint,
            entry.mint,
            zynk_core::CoreError::InvalidAccount
        );
        require_keys_eq!(
            token_account.owner,
            core_pdv_address(PARTNER_ID, &entry.suffix),
            zynk_core::CoreError::InvalidAccount
        );
        destination_accounts.push(destination);
    }

    for (mint_index, mint_key) in mint_keys.iter().enumerate() {
        let entry_indexes: Vec<usize> = work
            .iter()
            .enumerate()
            .filter_map(|(index, entry)| (entry.mint == *mint_key).then_some(index))
            .collect();
        let total_obligation = entry_indexes.iter().try_fold(0u64, |sum, index| {
            sum.checked_add(work[*index].obligation)
                .ok_or(ProgramError::ArithmeticOverflow)
        })?;
        let available = mint_accounts[mint_index].available;
        if available >= total_obligation {
            for index in &entry_indexes {
                work[*index].transferred = work[*index].obligation;
            }
        } else if total_obligation > 0 {
            allocate_proportionally(&mut work, &entry_indexes, available, total_obligation)?;
        }
    }

    let bump = ctx.bumps.mvault;
    let signer_seeds: &[&[u8]] = &[MVAULT_SEED, &[bump]];
    let signer = &[&signer_seeds[..]];
    for (destination_index, work_index) in settlement_indexes.iter().enumerate() {
        let entry = &work[*work_index];
        if entry.transferred == 0 {
            continue;
        }
        let mint_index = mint_keys
            .iter()
            .position(|mint| *mint == entry.mint)
            .ok_or(MantleError::InvalidRemainingAccounts)?;
        let accounts = &mint_accounts[mint_index];
        transfer_with_mvault_signer(
            &accounts.token_program,
            &accounts.source,
            &destination_accounts[destination_index],
            &accounts.mint,
            &ctx.accounts.mvault.to_account_info(),
            accounts.decimals,
            entry.transferred,
            signer,
        )?;
    }

    for (index, mint_key) in mint_keys.iter().enumerate() {
        let accounts = &mint_accounts[index];
        let total_transferred = work
            .iter()
            .filter(|entry| entry.mint == *mint_key)
            .try_fold(0u64, |sum, entry| {
                sum.checked_add(entry.transferred)
                    .ok_or(ProgramError::ArithmeticOverflow)
            })?;
        let surplus = accounts
            .available
            .checked_sub(total_transferred)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        if surplus > 0 && accounts.recipient.key != accounts.source.key {
            transfer_with_mvault_signer(
                &accounts.token_program,
                &accounts.source,
                &accounts.recipient,
                &accounts.mint,
                &ctx.accounts.mvault.to_account_info(),
                accounts.decimals,
                surplus,
                signer,
            )?;
            let recipient_after =
                read_token_account(&accounts.recipient, &accounts.token_program)?;
            let amount_received = recipient_after
                .amount
                .checked_sub(accounts.recipient_amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            emit!(FundsTransferred {
                partner_id: PARTNER_ID.to_string(),
                kind: TransferKind::ManagerSurplus,
                mint: *mint_key,
                amount: amount_received,
                authority: ctx.accounts.authority.key(),
                recipient: *accounts.recipient.key,
            });
        }
    }

    let timestamp = Clock::get()?.unix_timestamp;
    let settlements: Vec<SettledAmount> = settlement_indexes
        .iter()
        .filter_map(|index| {
            let entry = &work[*index];
            let remaining = entry.obligation - entry.transferred;
            let changed = match entry.original_obligation {
                Some(original) => original != remaining || remaining == 0 || entry.transferred > 0,
                None => remaining > 0 || entry.transferred > 0,
            };
            changed.then(|| SettledAmount {
                suffix: entry.suffix.clone(),
                mint: entry.mint,
                obligation: entry.obligation,
                transferred: entry.transferred,
                remaining,
            })
        })
        .collect();

    let mvault = &mut ctx.accounts.mvault;
    mvault.state = work
        .into_iter()
        .filter_map(|entry| {
            let delta = entry.obligation - entry.transferred;
            (delta > 0).then_some(Obligation {
                suffix: entry.suffix,
                delta,
                mint: entry.mint,
            })
        })
        .collect();
    mvault.last_executed_at = timestamp;
    mvault.last_merkle_root = merkle_root;

    if timelock_scheduled {
        zynk_core::close_account(timelock_account, &ctx.accounts.authority)?;
        emit!(TimelockRevoked {
            authority: ctx.accounts.authority.key(),
        });
    }

    emit!(Executed {
        partner_id: PARTNER_ID.to_string(),
        merkle_root,
        settlements,
        timestamp,
    });
    Ok(())
}

fn allocate_proportionally(
    work: &mut [WorkEntry],
    entry_indexes: &[usize],
    available: u64,
    total_obligation: u64,
) -> Result<()> {
    let mut distributed = 0u64;
    let mut remainders = Vec::with_capacity(entry_indexes.len());
    for index in entry_indexes {
        let obligation = work[*index].obligation;
        let product = u128::from(available)
            .checked_mul(u128::from(obligation))
            .ok_or(ProgramError::ArithmeticOverflow)?;
        let denominator = u128::from(total_obligation);
        let amount =
            u64::try_from(product / denominator).map_err(|_| ProgramError::ArithmeticOverflow)?;
        let remainder = product % denominator;
        work[*index].transferred = amount;
        distributed = distributed
            .checked_add(amount)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        remainders.push((*index, remainder));
    }

    let extra = available
        .checked_sub(distributed)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    remainders.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
    let extra_count = usize::try_from(extra).map_err(|_| ProgramError::ArithmeticOverflow)?;
    require!(
        extra_count <= remainders.len(),
        MantleError::InvalidRemainingAccounts
    );
    for (index, _) in remainders.into_iter().take(extra_count) {
        work[index].transferred = work[index]
            .transferred
            .checked_add(1)
            .ok_or(ProgramError::ArithmeticOverflow)?;
    }
    Ok(())
}

fn execute_as_partner<'info>(
    ctx: Context<'_, '_, '_, 'info, Execute<'info>>,
    mints: Vec<Pubkey>,
) -> Result<()> {
    let authority = ctx.accounts.authority.key();
    require!(
        ctx.accounts.mvault.whitelisted_wallets.contains(&authority),
        zynk_core::CoreError::Unauthorized
    );
    for (index, mint) in mints.iter().enumerate() {
        require!(!mints[..index].contains(mint), MantleError::DuplicateMint);
    }

    let has_whitelisted_mint = mints.iter().any(|mint| {
        ctx.accounts
            .config
            .whitelisted_token_mints
            .contains(mint)
    });

    let (token_accounts, timelock_info) = if has_whitelisted_mint {
        let timelock_account = ctx
            .remaining_accounts
            .first()
            .ok_or(MantleError::InvalidRemainingAccounts)?;

        let (expected_timelock, _) = Pubkey::find_program_address(
            &[TIMELOCK_SEED],
            ctx.program_id,
        );
        require_keys_eq!(
            *timelock_account.key,
            expected_timelock,
            zynk_core::CoreError::InvalidAccount
        );
        require_keys_eq!(
            *timelock_account.owner,
            *ctx.program_id,
            MantleError::TimelockNotScheduled
        );

        let timelock = {
            let data = timelock_account.try_borrow_data()?;
            let mut slice = &data[..];
            Timelock::try_deserialize(&mut slice)?
        };

        let current_time = Clock::get()?.unix_timestamp;
        require!(
            current_time >= timelock.eta,
            zynk_core::CoreError::ActionUnderReview
        );

        (&ctx.remaining_accounts[1..], Some(timelock_account))
    } else {
        (ctx.remaining_accounts, None)
    };

    require!(
        token_accounts.len() == mints.len() * 4,
        MantleError::InvalidRemainingAccounts
    );

    let bump = ctx.bumps.mvault;
    let signer_seeds: &[&[u8]] = &[MVAULT_SEED, &[bump]];
    let signer = &[&signer_seeds[..]];

    for (index, mint_key) in mints.iter().enumerate() {
        let base = index * 4;
        let mint_info = token_accounts[base].clone();
        let source_info = token_accounts[base + 1].clone();
        let token_program = token_accounts[base + 2].clone();
        let recipient_info = token_accounts[base + 3].clone();
        require_keys_eq!(*mint_info.key, *mint_key, zynk_core::CoreError::InvalidAccount);

        let mint = read_mint(&mint_info, &token_program)?;
        let source = read_token_account(&source_info, &token_program)?;
        let recipient = read_token_account(&recipient_info, &token_program)?;
        require_keys_eq!(
            source.owner,
            ctx.accounts.mvault.key(),
            zynk_core::CoreError::InvalidAccount
        );
        require_keys_eq!(source.mint, *mint_key, zynk_core::CoreError::InvalidAccount);
        require_keys_eq!(recipient.mint, *mint_key, zynk_core::CoreError::InvalidAccount);
        require!(
            recipient.owner == authority
                || ctx
                    .accounts
                    .mvault
                    .whitelisted_wallets
                    .contains(&recipient.owner),
            MantleError::InvalidSurplusRecipient
        );
        require!(
            source_info.key != recipient_info.key,
            zynk_core::CoreError::InvalidAccount
        );

        let reserved = ctx
            .accounts
            .mvault
            .state
            .iter()
            .filter(|entry| entry.mint == *mint_key)
            .try_fold(0u64, |sum, entry| {
                sum.checked_add(entry.delta)
                    .ok_or(ProgramError::ArithmeticOverflow)
            })?;
        let amount = source.amount.saturating_sub(reserved);
        if amount > 0 {
            transfer_with_mvault_signer(
                &token_program,
                &source_info,
                &recipient_info,
                &mint_info,
                &ctx.accounts.mvault.to_account_info(),
                mint.decimals,
                amount,
                signer,
            )?;
            let recipient_after = read_token_account(&recipient_info, &token_program)?;
            let amount_received = recipient_after
                .amount
                .checked_sub(recipient.amount)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            emit!(FundsTransferred {
                partner_id: PARTNER_ID.to_string(),
                kind: TransferKind::WalletWithdrawal,
                mint: *mint_key,
                amount: amount_received,
                authority,
                recipient: *recipient_info.key,
            });
        }
    }

    if let Some(timelock_acc) = timelock_info {
        zynk_core::close_account(timelock_acc, &ctx.accounts.authority)?;
    }
    Ok(())
}
