import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createMint,
  getMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";
import { createHash } from "crypto";
import { ADMIN_KEYPAIR, GUARDIAN_KEYPAIR } from "./addresses";
import { ZynkCore } from "../target/types/zynk_core";
import { ZynkMantle } from "../target/types/zynk_mantle";

const PARTNER_ID = "zp_700100";
const PARTNER_EXECUTION_TIMELOCK_SECONDS = 2;
const suffix = "";
const derivedCorePartnerKey = (partner: string, partnerSuffix: string) =>
  Buffer.from(
    createHash("sha256")
      .update(`${partner}${partnerSuffix}`)
      .digest("hex")
      .slice(0, 32)
  );
const writableAccounts = (accounts: PublicKey[]) =>
  accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }));
const readonlyAccount = (pubkey: PublicKey) => ({
  pubkey,
  isSigner: false,
  isWritable: false,
});

describe("zynk-mantle", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const core = anchor.workspace.ZynkCore as Program<ZynkCore>;
  const program = anchor.workspace.ZynkMantle as Program<ZynkMantle>;
  const manager = provider.wallet.payer;
  const partner = anchor.web3.Keypair.generate();
  const partner2 = anchor.web3.Keypair.generate();
  const intruder = anchor.web3.Keypair.generate();
  const [mvault] = PublicKey.findProgramAddressSync(
    [Buffer.from("mvault")],
    program.programId
  );
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("config")],
    core.programId
  );
  let approvedMint: PublicKey;
  let unapprovedMint: PublicKey;
  let mvaultApprovedAta: PublicKey;
  let mvaultUnapprovedAta: PublicKey;
  let partnerApprovedAta: PublicKey;
  let partnerUnapprovedAta: PublicKey;
  let corePdvAta: PublicKey;

  const tokenAmount = async (account: PublicKey) =>
    Number(
      (await provider.connection.getTokenAccountBalance(account)).value.amount
    );

  const requestPda = (kind: "wallets" | "suffixes") =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("request"), Buffer.from(kind)],
      program.programId
    )[0];
  const [timelockPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("timelock")],
    program.programId
  );
  const requestTimelock = (caller = partner) =>
    program.methods
      .requestTimelock()
      .accounts({
        timelock: timelockPda,
        mvault,
        authority: caller.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([caller])
      .rpc();

  const revokeTimelock = (caller = partner) =>
    program.methods
      .revokeTimelock()
      .accounts({
        timelock: timelockPda,
        mvault,
        config,
        authority: caller.publicKey,
      } as any)
      .signers([caller])
      .rpc();

  const revoke = (caller = partner) =>
    program.methods
      .revokeTimelock()
      .accounts({
        timelock: timelockPda,
        mvault,
        config,
        authority: caller.publicKey,
      } as any)
      .signers([caller])
      .rpc();

  const createAta = async (mint: PublicKey, owner: PublicKey) =>
    (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        manager,
        mint,
        owner,
        true,
        undefined,
        undefined,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    ).address;

  const managerExecute = (
    delta: number,
    root: Buffer,
    destination = mvaultApprovedAta
  ) =>
    program.methods
      .execute({
        manager: {
          obligations: [
            {
              suffix,
              delta: new anchor.BN(delta),
              mint: approvedMint,
            },
          ],
          merkleRoot: [...root],
        },
      } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([destination, corePdvAta]),
      ])
      .signers([manager])
      .rpc();

  const partnerExecute = (
    mints: PublicKey[],
    tokenAccounts: any[],
    includeTimelock = false
  ) =>
    program.methods
      .execute({ wallet: { mints } } as any)
      .accounts({
        mvault,
        config,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        ...(includeTimelock ? writableAccounts([timelockPda]) : []),
        ...tokenAccounts,
      ])
      .signers([partner])
      .rpc();

  const expectRefusal = async (
    attempt: () => Promise<string>,
    reason: RegExp
  ) => {
    let failure: any;
    try {
      await attempt();
    } catch (error) {
      failure = error;
    }
    assert.isDefined(failure, `Expected failure matching ${reason}`);
    assert.match(String(failure.message), reason);
  };

  before(async () => {
    for (const keypair of [
      partner,
      partner2,
      intruder,
      ADMIN_KEYPAIR,
      GUARDIAN_KEYPAIR,
    ]) {
      const signature = await provider.connection.requestAirdrop(
        keypair.publicKey,
        2 * anchor.web3.LAMPORTS_PER_SOL
      );
      await provider.connection.confirmTransaction(signature, "confirmed");
    }

    let coreSettings: any = null;
    try {
      coreSettings = await core.account.config.fetch(config);
    } catch (_) {}

    if (!coreSettings) {
      approvedMint = await createMint(
        provider.connection,
        manager,
        manager.publicKey,
        null,
        6
      );
      await core.methods
        .initialize(ADMIN_KEYPAIR.publicKey, GUARDIAN_KEYPAIR.publicKey, [
          approvedMint,
        ])
        .accounts({ manager: manager.publicKey } as any)
        .signers([manager])
        .rpc();
    } else {
      const managerMint = await Promise.all(
        coreSettings.whitelistedTokenMints.map(async (mint) => {
          try {
            const state = await getMint(provider.connection, mint);
            return state.mintAuthority?.equals(manager.publicKey) ? mint : null;
          } catch (_) {
            return null;
          }
        })
      );
      const availableMint = managerMint.find((mint) => mint !== null);
      if (!availableMint) {
        throw new Error(
          "Core needs a manager-minted allowed mint for the Mantle fixture"
        );
      }
      approvedMint = availableMint;
    }

    unapprovedMint = await createMint(
      provider.connection,
      manager,
      manager.publicKey,
      null,
      6
    );
    mvaultApprovedAta = await createAta(approvedMint, mvault);
    mvaultUnapprovedAta = await createAta(unapprovedMint, mvault);
    partnerApprovedAta = await createAta(approvedMint, partner.publicKey);
    partnerUnapprovedAta = await createAta(unapprovedMint, partner.publicKey);

    const corePartnerKey = derivedCorePartnerKey(PARTNER_ID, suffix);
    const [corePdv] = PublicKey.findProgramAddressSync(
      [Buffer.from("partner_deposit_vault"), corePartnerKey],
      core.programId
    );
    corePdvAta = await createAta(approvedMint, corePdv);
  });

  it("initializes the mvault and records manager obligations", async () => {
    await expectRefusal(
      () =>
        program.methods
          .initialize(
            [partner.publicKey],
            [suffix],
            new anchor.BN(PARTNER_EXECUTION_TIMELOCK_SECONDS)
          )
          .accounts({
            mvault,
            config,
            manager: intruder.publicKey,
            systemProgram: SystemProgram.programId,
          } as any)
          .signers([intruder])
          .rpc(),
      /Unauthorized/
    );

    await expectRefusal(
      () =>
        program.methods
          .initialize([partner.publicKey], [suffix], new anchor.BN(-1))
          .accounts({
            mvault,
            config,
            manager: manager.publicKey,
            systemProgram: SystemProgram.programId,
          } as any)
          .signers([manager])
          .rpc(),
      /InvalidTimelockDuration/
    );

    await program.methods
      .initialize(
        [partner.publicKey],
        [suffix],
        new anchor.BN(PARTNER_EXECUTION_TIMELOCK_SECONDS)
      )
      .accounts({
        mvault,
        config,
        manager: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([manager])
      .rpc();

    const initial = await program.account.mvault.fetch(mvault);

    assert.deepEqual(initial.allowedSuffixes, [suffix]);
    assert.equal(initial.allowedSuffixes[0], "");
    assert.equal(initial.state.length, 0);
    assert.equal(
      initial.timelockDuration.toNumber(),
      PARTNER_EXECUTION_TIMELOCK_SECONDS
    );

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      50_000
    );
    const root = createHash("sha256").update("orders-1").digest();
    await managerExecute(100_000, root);

    const updated = await program.account.mvault.fetch(mvault);
    assert.equal(updated.state.length, 1);
    assert.equal(updated.state[0].suffix, suffix);
    assert.equal(updated.state[0].delta.toNumber(), 50_000);

    assert.deepEqual(Buffer.from(updated.lastMerkleRoot), root);
    assert.isAbove(updated.lastExecutedAt.toNumber(), 0);
    assert.equal(await tokenAmount(corePdvAta), 50_000);
  });

  it("manager replaces carried amounts and sends optional surplus", async () => {
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      100_000
    );
    await program.methods
      .execute({
        manager: {
          obligations: [
            { suffix, delta: new anchor.BN(50_000), mint: approvedMint },
          ],
          merkleRoot: [...createHash("sha256").update("orders-2").digest()],
        },
      } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([partnerApprovedAta, corePdvAta]),
      ])
      .signers([manager])
      .rpc();

    const updated = await program.account.mvault.fetch(mvault);
    assert.lengthOf(updated.state, 0);
    assert.equal(await tokenAmount(corePdvAta), 100_000);
    assert.equal(await tokenAmount(partnerApprovedAta), 50_000);

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      25_000
    );
    await managerExecute(
      0,
      createHash("sha256").update("orders-without-recipient").digest()
    );
    assert.equal(await tokenAmount(mvaultApprovedAta), 25_000);
  });

  it("timelocks partner execution for Core-whitelisted mints and bypasses it otherwise", async () => {
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      40_000
    );
    await mintTo(
      provider.connection,
      manager,
      unapprovedMint,
      mvaultUnapprovedAta,
      manager.publicKey,
      30_000
    );
    const before = await program.account.mvault.fetch(mvault);
    const approvedAccounts = [
      readonlyAccount(approvedMint),
      ...writableAccounts([mvaultApprovedAta]),
      readonlyAccount(TOKEN_PROGRAM_ID),
      ...writableAccounts([partnerApprovedAta]),
    ];
    const unapprovedAccounts = [
      readonlyAccount(unapprovedMint),
      ...writableAccounts([mvaultUnapprovedAta]),
      readonlyAccount(TOKEN_PROGRAM_ID),
      ...writableAccounts([partnerUnapprovedAta]),
    ];

    // Attempting execution with whitelisted mint before scheduling timelock must fail.
    await expectRefusal(
      () => partnerExecute([approvedMint], approvedAccounts, true),
      /TimelockNotScheduled/
    );

    // Non-whitelisted wallet cannot request timelock.
    await expectRefusal(() => requestTimelock(intruder), /Unauthorized/);

    // Partner reserves timelock.
    await requestTimelock(partner);
    const scheduled = await program.account.timelock.fetch(timelockPda);
    assert.isAbove(scheduled.eta.toNumber(), 0);
    assert.isTrue(scheduled.authority.equals(partner.publicKey));

    // Unauthorized caller cannot revoke timelock.
    await expectRefusal(() => revokeTimelock(intruder), /Unauthorized/);

    // Manager can revoke timelock.
    await revokeTimelock(manager);
    assert.isNull(await program.account.timelock.fetchNullable(timelockPda));

    // Revoking when unscheduled must fail.
    await expectRefusal(
      () => revokeTimelock(manager),
      /AccountNotInitialized|InvalidAccount/
    );

    // Partner reserves timelock again.
    await requestTimelock(partner);

    // Partner can revoke timelock.
    await revoke(partner);
    assert.isNull(await program.account.timelock.fetchNullable(timelockPda));

    // Partner requests timelock for execution.
    await requestTimelock(partner);

    // Attempting to execute before timelock elapses must fail.
    await expectRefusal(
      () => partnerExecute([approvedMint], approvedAccounts, true),
      /ActionUnderReview/
    );

    // Wait for timelock to elapse.
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    // Partner executes withdrawal for whitelisted mint.
    await partnerExecute([approvedMint], approvedAccounts, true);
    assert.equal(await tokenAmount(partnerApprovedAta), 115_000);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);

    // Timelock PDA must be closed after execution.
    assert.isNull(await program.account.timelock.fetchNullable(timelockPda));

    // Subsequent execution with whitelisted mint without a new schedule must fail.
    await expectRefusal(
      () => partnerExecute([approvedMint], approvedAccounts, true),
      /TimelockNotScheduled/
    );

    // Core-unapproved mint requires no timelock schedule or waiting period.
    await partnerExecute([unapprovedMint], unapprovedAccounts, false);
    assert.equal(await tokenAmount(partnerUnapprovedAta), 30_000);
    assert.equal(await tokenAmount(mvaultUnapprovedAta), 0);

    const after = await program.account.mvault.fetch(mvault);
    assert.equal(
      after.lastExecutedAt.toString(),
      before.lastExecutedAt.toString()
    );
    assert.deepEqual(
      Buffer.from(after.lastMerkleRoot),
      Buffer.from(before.lastMerkleRoot)
    );
    assert.deepEqual(after.state, before.state);
  });

  it("records obligations and the Merkle root with no mvault balance", async () => {
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    const pdvBalanceBefore = await tokenAmount(corePdvAta);
    const root = createHash("sha256").update("orders-without-balance").digest();

    await managerExecute(12_345, root);

    const after = await program.account.mvault.fetch(mvault);
    assert.equal(after.state.length, 1);
    assert.equal(after.state[0].delta.toNumber(), 12_345);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    assert.equal(await tokenAmount(corePdvAta), pdvBalanceBefore);
    assert.deepEqual(Buffer.from(after.lastMerkleRoot), root);
  });

  it("emits effective obligations for entries omitted from the manager input", async () => {
    const { events } = await program.methods
      .execute({
        manager: {
          obligations: [],
          merkleRoot: [
            ...createHash("sha256").update("carried-obligation").digest(),
          ],
        },
      } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([mvaultApprovedAta, corePdvAta]),
      ])
      .signers([manager])
      .simulate();

    const executed = events.find((event) => event.name === "executed");
    assert.isDefined(executed);
    const settlements = (executed!.data as any).settlements;
    assert.lengthOf(settlements, 1);
    assert.equal(settlements[0].suffix, suffix);
    assert.isTrue(settlements[0].mint.equals(approvedMint));
    assert.equal(settlements[0].obligation.toNumber(), 12_345);
    assert.equal(settlements[0].transferred.toNumber(), 0);
    assert.equal(settlements[0].remaining.toNumber(), 12_345);
    assert.notProperty(settlements[0], "requested");
  });

  it("manager replaces stored obligations and can explicitly clear them", async () => {
    const before = await program.account.mvault.fetch(mvault);
    assert.equal(before.state[0].delta.toNumber(), 12_345);
    const pdvBalanceBefore = await tokenAmount(corePdvAta);

    for (const [index, delta] of [7_000, 20_000, 20_000, 0].entries()) {
      const root = createHash("sha256")
        .update(`replacement-${index}-${delta}`)
        .digest();
      await managerExecute(delta, root);

      const after = await program.account.mvault.fetch(mvault);
      if (delta === 0) {
        assert.lengthOf(after.state, 0);
      } else {
        assert.lengthOf(after.state, 1);
        assert.equal(after.state[0].delta.toNumber(), delta);
      }
      assert.equal(await tokenAmount(mvaultApprovedAta), 0);
      assert.equal(await tokenAmount(corePdvAta), pdvBalanceBefore);
      assert.deepEqual(Buffer.from(after.lastMerkleRoot), root);
    }
  });

  it("removes settled pairs and keeps manager state bounded", async () => {
    const pairSuffixes = Array.from(
      { length: 16 },
      (_, index) => `settled-${index}`
    );
    const suffixRequest = requestPda("suffixes");
    const setAllowedSuffixes = async (suffixes: string[]) => {
      await program.methods
        .updateAllowedSuffixes(suffixes)
        .accounts({
          config,
          mvault,
          request: suffixRequest,
          authority: ADMIN_KEYPAIR.publicKey,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([ADMIN_KEYPAIR])
        .rpc();
      await program.methods
        .resolveRequest()
        .accounts({
          request: suffixRequest,
          mvault,
          config,
          authority: partner.publicKey,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([partner])
        .rpc();
    };

    await setAllowedSuffixes(pairSuffixes);
    const pdvAccounts: PublicKey[] = [];
    for (const pairSuffix of pairSuffixes) {
      const corePartnerKey = derivedCorePartnerKey(PARTNER_ID, pairSuffix);
      const [corePdv] = PublicKey.findProgramAddressSync(
        [Buffer.from("partner_deposit_vault"), corePartnerKey],
        core.programId
      );
      pdvAccounts.push(await createAta(approvedMint, corePdv));
    }

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      pairSuffixes.length * 1_000
    );
    for (const [index, pairSuffix] of pairSuffixes.entries()) {
      const root = createHash("sha256")
        .update(`settled-pair-${index}`)
        .digest();
      await program.methods
        .execute({
          manager: {
            obligations: [
              {
                suffix: pairSuffix,
                delta: new anchor.BN(1_000),
                mint: approvedMint,
              },
            ],
            merkleRoot: [...root],
          },
        } as any)
        .accounts({
          mvault,
          config,
          authority: manager.publicKey,
          systemProgram: SystemProgram.programId,
        } as any)
        .remainingAccounts([
          readonlyAccount(approvedMint),
          ...writableAccounts([mvaultApprovedAta]),
          readonlyAccount(TOKEN_PROGRAM_ID),
          ...writableAccounts([mvaultApprovedAta, pdvAccounts[index]]),
        ])
        .signers([manager])
        .rpc();
      assert.lengthOf((await program.account.mvault.fetch(mvault)).state, 0);
    }

    const openSuffixes = pairSuffixes.slice(0, 10);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    for (const [index, openSuffix] of openSuffixes.entries()) {
      const openRoot = createHash("sha256")
        .update(`open-pair-${index}`)
        .digest();
      await program.methods
        .execute({
          manager: {
            obligations: [
              {
                suffix: openSuffix,
                delta: new anchor.BN(1_000_000),
                mint: approvedMint,
              },
            ],
            merkleRoot: [...openRoot],
          },
        } as any)
        .accounts({
          mvault,
          config,
          authority: manager.publicKey,
          systemProgram: SystemProgram.programId,
        } as any)
        .remainingAccounts([
          readonlyAccount(approvedMint),
          ...writableAccounts([mvaultApprovedAta]),
          readonlyAccount(TOKEN_PROGRAM_ID),
          ...writableAccounts([mvaultApprovedAta]),
          ...writableAccounts(pdvAccounts.slice(0, index + 1)),
        ])
        .preInstructions([
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ])
        .signers([manager])
        .rpc();
    }

    const openState = await program.account.mvault.fetch(mvault);
    assert.lengthOf(openState.state, 10);
    assert.isTrue(openState.state.every((entry) => entry.delta.toNumber() > 0));
    const outstanding = openState.state.reduce(
      (total, entry) => total + entry.delta.toNumber(),
      0
    );
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      outstanding
    );

    const settleRoot = createHash("sha256").update("settle-ten-pairs").digest();
    await program.methods
      .execute({
        manager: { obligations: [], merkleRoot: [...settleRoot] },
      } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([mvaultApprovedAta]),
        ...writableAccounts(pdvAccounts.slice(0, 10)),
      ])
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ])
      .signers([manager])
      .rpc();
    assert.lengthOf((await program.account.mvault.fetch(mvault)).state, 0);
    const allocatedSize = (await provider.connection.getAccountInfo(mvault))!
      .data.length;

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      1_000
    );
    const reuseRoot = createHash("sha256")
      .update("reuse-settled-pair")
      .digest();
    await program.methods
      .execute({
        manager: {
          obligations: [
            {
              suffix: pairSuffixes[10],
              delta: new anchor.BN(1_000),
              mint: approvedMint,
            },
          ],
          merkleRoot: [...reuseRoot],
        },
      } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts([
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([mvaultApprovedAta, pdvAccounts[10]]),
      ])
      .signers([manager])
      .rpc();
    assert.lengthOf((await program.account.mvault.fetch(mvault)).state, 0);
    assert.equal(
      (await provider.connection.getAccountInfo(mvault))!.data.length,
      allocatedSize
    );

    await setAllowedSuffixes([suffix]);
  });

  it("requires opposite signer sets for requests and limits revocation to the Core admin", async () => {
    const adminRequest = requestPda("suffixes");
    await expectRefusal(
      () =>
        program.methods
          .updateAllowedSuffixes([suffix, "fees"])
          .accounts({
            config,
            mvault,
            request: adminRequest,
            authority: manager.publicKey,
            systemProgram: SystemProgram.programId,
          } as any)
          .signers([manager])
          .rpc(),
      /Unauthorized/
    );
    await program.methods
      .updateAllowedSuffixes([suffix, "fees"])
      .accounts({
        config,
        mvault,
        request: adminRequest,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();

    await expectRefusal(
      () =>
        program.methods
          .resolveRequest()
          .accounts({
            request: adminRequest,
            mvault,
            config,
            authority: manager.publicKey,
            systemProgram: SystemProgram.programId,
          } as any)
          .signers([manager])
          .rpc(),
      /Unauthorized/
    );

    await program.methods
      .resolveRequest()
      .accounts({
        request: adminRequest,
        mvault,
        config,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([partner])
      .rpc();
    assert.deepEqual(
      (await program.account.mvault.fetch(mvault)).allowedSuffixes,
      [suffix, "fees"]
    );

    const walletRequest = requestPda("wallets");
    await program.methods
      .updateWhitelistedWallets([partner.publicKey, partner2.publicKey])
      .accounts({
        config,
        mvault,
        request: walletRequest,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([partner])
      .rpc();
    await program.methods
      .resolveRequest()
      .accounts({
        request: walletRequest,
        mvault,
        config,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();

    const revokeRequest = requestPda("suffixes");
    await program.methods
      .updateAllowedSuffixes([suffix])
      .accounts({
        config,
        mvault,
        request: revokeRequest,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([partner])
      .rpc();
    await expectRefusal(
      () =>
        program.methods
          .revokeRequest()
          .accounts({
            request: revokeRequest,
            mvault,
            config,
            admin: manager.publicKey,
          } as any)
          .signers([manager])
          .rpc(),
      /Unauthorized/
    );
    await program.methods
      .revokeRequest()
      .accounts({
        request: revokeRequest,
        mvault,
        config,
        admin: ADMIN_KEYPAIR.publicKey,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    assert.isNull(await provider.connection.getAccountInfo(revokeRequest));

    const addManagerWalletRequest = requestPda("wallets");
    await program.methods
      .updateWhitelistedWallets([partner.publicKey, manager.publicKey])
      .accounts({
        config,
        mvault,
        request: addManagerWalletRequest,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    await program.methods
      .resolveRequest()
      .accounts({
        request: addManagerWalletRequest,
        mvault,
        config,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([partner])
      .rpc();

    const removeExecutorRequest = requestPda("wallets");
    await program.methods
      .updateWhitelistedWallets([partner2.publicKey])
      .accounts({
        config,
        mvault,
        request: removeExecutorRequest,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    await expectRefusal(
      () =>
        program.methods
          .resolveRequest()
          .accounts({
            request: removeExecutorRequest,
            mvault,
            config,
            authority: ADMIN_KEYPAIR.publicKey,
            systemProgram: SystemProgram.programId,
          } as any)
          .signers([ADMIN_KEYPAIR])
          .rpc(),
      /Unauthorized/
    );
    await program.methods
      .resolveRequest()
      .accounts({
        request: removeExecutorRequest,
        mvault,
        config,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([partner])
      .rpc();
    assert.deepEqual(
      (await program.account.mvault.fetch(mvault)).whitelistedWallets,
      [partner2.publicKey]
    );
  });
});
