# Zynk Mantle Mvault

Each partner deployment owns one Mantle account at PDA seed `[b"mvault"]`. This Mvault account holds the program configuration and is also the authority for its token accounts. Initialization and manager-mode execution use the Zynk Core manager. The Mvault stores a local `admin` that directly controls its configuration; changing it requires a manager request and approval through Core's timelock authorities.

## Mvault data

The Mvault stores:

- `admin: Pubkey`
- `whitelisted_wallets: Vec<Pubkey>`
- `allowed_suffixes: Vec<String>`
- `timelock_duration: i64`
- `last_executed_at: i64`
- `last_merkle_root: [u8; 32]`
- `state: Vec<Obligation>`

`PARTNER_ID` is a program constant in `src/constants.rs` and is not stored in the Mvault. The current value is `zp_700100`; set it to the partner's identifier for that program deployment.

`state` lives directly in the Mvault and starts empty. Each `Obligation` records the unpaid amount for one suffix and mint. `delta` is the raw base-unit amount for its mint, not USD or a UI-scaled amount; for a six-decimal mint, 1.5 tokens is `1_500_000` base units. Pairs are removed from `state` once their remaining amount reaches zero.

## Configuration authority

At initialization, the Core manager supplies the initial `admin` address. That Mvault admin directly calls `update_whitelisted_wallets`, `update_allowed_suffixes`, and `update_timelock_duration`; the duration must be nonnegative. Each update emits an event with the signer and previous/new values. Wallet and suffix updates reallocate the Mvault when needed and do not shrink its allocated account size.

To change the Mvault admin, either Core's manager or the current Mvault admin calls `request_admin_change` with the proposed nonzero address. The single pending request is stored in its Mantle PDA with a 24-hour ETA. Either the Core admin or guardian may call `acknowledge_admin_change`; an acknowledgment permits execution before the ETA. The signer who requested or acknowledged the change cannot execute it. Either the Core admin or current Mvault admin may call `cancel_admin_change` at any time while the request is pending, including after acknowledgment; cancellation closes the request PDA, refunds its rent to the caller, and emits `AdminChangeCancelled`. The request, execution, and cancellation events include the signer and the previous and proposed/new admin addresses. After the ETA or an acknowledgment, either the current Mvault admin or Core admin may call `execute_admin_change`; execution updates the Mvault admin and closes the request PDA. This keeps routine partner configuration local to the Mvault while requiring separate approval for admin rotation.

## `execute`

The instruction accepts one of two plans:

- `Manager { obligations, merkle_root }`: only the Core manager may call. The supplied root must differ from the Mvault's last manager root (initially all zero). Submitted obligations replace the stored deltas for matching suffix/mint pairs: pass the full current outstanding amount, not an increment. An explicit zero clears that pair's obligation; omitted pairs retain their stored obligations and are still processed. Pairs with no remaining amount are removed from `state` after settlement. Only Core-whitelisted mints are settled. Existing obligations for delisted mints remain unchanged and reserved, are omitted from settlement, and can be settled after the mint is re-listed; updates submitted for those existing pairs are ignored. New obligations for unlisted mints are rejected. If a mint's balance is insufficient, the available funds are allocated proportionally with deterministic remainder handling, and each pair's unpaid balance is stored. Optional surplus destinations are passed per mint; use that mint's Mvault token account as the destination marker to leave surplus in the Mvault. A successful manager execution closes any scheduled withdrawal timelock, whether or not it has matured, refunds its rent to the manager, and emits `TimelockRevoked`. This branch also updates the state, timestamp, Merkle root, and emits `Executed`.
- `Wallet { mints }`: only a whitelisted wallet may call. It may use mints that are not Core-whitelisted. For each mint, the amount reserved is the sum of all stored `delta` values for that mint, including obligations for currently delisted mints; the wallet can withdraw the balance above that reserve to a token account owned by itself or another whitelisted wallet. This branch does not change state, timestamp, or Merkle root. A positive wallet transfer emits `FundsTransferred` with `kind = WalletWithdrawal`.

`Executed.settlements` reports only pairs changed by execution: pairs that transferred funds, whose obligation changed, or whose stored entry was removed. Each item reports the effective `obligation` before transfers, the amount `transferred`, and the `remaining` unpaid amount. Unchanged carried obligations and delisted-mint obligations are omitted.

`FundsTransferred` is emitted for wallet withdrawals and manager surplus transfers, distinguished by `kind` (`WalletWithdrawal` or `ManagerSurplus`). Its `amount` is the net amount credited to `recipient`, which is the destination token account; `authority` is the signer who initiated the transfer. Thus `amount` reflects Token-2022 transfer fees. No event is emitted for a zero-value wallet withdrawal or when surplus is left in the Mvault.

### Supplying token accounts

The mint list or obligations are instruction data, while the variable number of actual Solana accounts is supplied through Anchor's `remaining_accounts`. The fixed `execute` accounts are `mvault`, `config`, `authority`, and `system_program`.

Manager-plan remaining accounts begin with the writable withdrawal timelock PDA at `[b"timelock"]`, even when no timelock is scheduled. It is followed by four accounts per distinct listed mint being settled (mint, Mvault token account, token program, optional surplus destination; pass the Mvault token account again to omit the destination), then one Core PDV token account per pair processed for those mints. Delisted-mint pairs are omitted from these account groups. Existing eligible state entries come first in stored order; new eligible pairs are appended in the order they appear in `obligations`.

Wallet-plan remaining accounts are four accounts per requested mint (mint, Mvault token account, token program, destination token account), in the same order as the `mints` input. If any requested mint is Core-whitelisted, prepend the writable timelock PDA; it must be scheduled and matured.

Both the classic SPL Token program and Token-2022 are accepted. New manager obligations require a Core-whitelisted mint; existing obligations for delisted mints are retained but skipped until relisting. Core rejects transfer-fee mints. Wallet execution does not check Core's mint allowlist or Token-2022 extensions, so extension-dependent transfers may fail or deliver less than the requested amount.

## Core PDV key derivation

Mantle concatenates `PARTNER_ID` and the suffix (with no delimiter), hashes the UTF-8 bytes with SHA-256, formats the digest as lowercase hexadecimal, then copies the first 32 ASCII hex bytes as the derived partner key. This matches Orbit's `hashed` helper. Core derives the PDV PDA using its existing seeds `[b"partner_deposit_vault", derived_partner_key]`. The Core seed is intentionally unchanged. Off-chain order creation must use the same derived 32-byte key as its Core `partner_id`.

Token accounts for each mint must be created off-chain with the Mvault PDA as owner; the Core PDV token accounts must use the derived Core PDV PDA as owner.
