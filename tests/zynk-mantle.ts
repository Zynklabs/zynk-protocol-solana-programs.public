import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  AccountMeta,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createInitializeMintInstruction,
  createInitializeTransferFeeConfigInstruction,
  createMint,
  getMint,
  getMintLen,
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

  const requestPda = (kind: "wallets" | "suffixes" | "timelock_duration") =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("request"), Buffer.from(kind)],
      program.programId
    )[0];
  const requestTimelockDurationUpdate = (
    duration: anchor.BN,
    caller = ADMIN_KEYPAIR
  ) =>
    program.methods
      .updateTimelockDuration(duration)
      .accounts({
        config,
        mvault,
        request: requestPda("timelock_duration"),
        authority: caller.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([caller])
      .rpc();
  const requestContentHash = async (request: PublicKey) => {
    const accountInfo = await provider.connection.getAccountInfo(request);
    assert.isNotNull(accountInfo);
    return createHash("sha256")
      .update("zynk-mantle-request-v1")
      .update(accountInfo!.data)
      .digest();
  };
  const resolveRequest = async (
    request: PublicKey,
    resolver: anchor.web3.Keypair = partner,
    expectedHash?: Buffer
  ) => {
    const requestHash = expectedHash ?? (await requestContentHash(request));
    return program.methods
      .resolveRequest([...requestHash])
      .accounts({
        request,
        mvault,
        config,
        authority: resolver.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([resolver])
      .rpc();
  };
  const [timelockPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("timelock")],
    program.programId
  );
  const [wrongTimelockPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("timelock"), Buffer.from("wrong")],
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

  const createToken2022Ata = async (mint: PublicKey, owner: PublicKey) =>
    (
      await getOrCreateAssociatedTokenAccount(
        provider.connection,
        manager,
        mint,
        owner,
        true,
        undefined,
        undefined,
        TOKEN_2022_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    ).address;

  const managerSettlementAccounts = (destination = mvaultApprovedAta) => [
    readonlyAccount(approvedMint),
    ...writableAccounts([mvaultApprovedAta]),
    readonlyAccount(TOKEN_PROGRAM_ID),
    ...writableAccounts([destination, corePdvAta]),
  ];

  const managerExecution = (
    obligations: { suffix: string; delta: anchor.BN; mint: PublicKey }[],
    root: Buffer,
    remainingAccounts: AccountMeta[]
  ) =>
    program.methods
      .execute({ manager: { obligations, merkleRoot: [...root] } } as any)
      .accounts({
        mvault,
        config,
        authority: manager.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .remainingAccounts(remainingAccounts)
      .signers([manager]);

  const managerExecute = (
    delta: number,
    root: Buffer,
    destination = mvaultApprovedAta
  ) =>
    managerExecution(
      [{ suffix, delta: new anchor.BN(delta), mint: approvedMint }],
      root,
      [
        ...writableAccounts([timelockPda]),
        ...managerSettlementAccounts(destination),
      ]
    ).rpc();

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

  const expectManagerRefusal = async (
    attempt: () => Promise<string>,
    description: string
  ) => {
    let failure: any;
    try {
      await attempt();
    } catch (error) {
      failure = error;
    }
    assert.isDefined(failure, `Expected manager rejection: ${description}`);
    const logs: string[] = failure.logs || [];
    assert.isTrue(
      logs.some((line) =>
        line.startsWith(`Program ${program.programId.toBase58()} failed:`)
      ),
      `Expected a Mantle program failure for ${description}: ${String(failure)}`
    );
    return failure;
  };

  const confirmedTransaction = async (signature: string) => {
    await provider.connection.confirmTransaction(signature, "confirmed");
    const transaction = await provider.connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    assert.isNotNull(transaction, `Missing transaction ${signature}`);
    assert.isNotNull(
      transaction!.meta,
      `Missing transaction metadata ${signature}`
    );
    return transaction!;
  };

  const transactionEvents = (logs: string[]) =>
    Array.from(
      new anchor.EventParser(program.programId, program.coder).parseLogs(logs)
    );

  const sendFailedTransaction = async (
    instructions: anchor.web3.TransactionInstruction[],
    signers: anchor.web3.Keypair[] = []
  ) => {
    const { blockhash } = await provider.connection.getLatestBlockhash(
      "confirmed"
    );
    const transaction = new anchor.web3.Transaction({
      feePayer: manager.publicKey,
      recentBlockhash: blockhash,
    }).add(...instructions);
    transaction.sign(manager, ...signers);
    const signature = await provider.connection.sendRawTransaction(
      transaction.serialize(),
      { skipPreflight: true }
    );
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const receipt = await provider.connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (receipt?.meta) {
        assert.isNotNull(receipt.meta.err);
        return receipt;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Failed transaction was not confirmed: ${signature}`);
  };

  const assertManagerRefund = (
    meta: { preBalances: number[]; postBalances: number[]; fee: number },
    rent: number,
    mvaultRentChange: number
  ) => {
    const before = meta.preBalances[0];
    const after = meta.postBalances[0];
    const refund = after - before + meta.fee + mvaultRentChange;
    if (Number.isSafeInteger(before) && Number.isSafeInteger(after)) {
      assert.equal(refund, rent);
    } else {
      // RPC balances are JS numbers, which may round a heavily funded payer.
      const precision = Number.EPSILON * Math.max(before, after);
      assert.closeTo(refund, rent, precision);
    }
  };

  const waitForTimelock = async (eta: anchor.BN) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const clock = await provider.connection.getAccountInfo(
        SYSVAR_CLOCK_PUBKEY,
        "confirmed"
      );
      assert.isNotNull(clock, "Clock sysvar is unavailable");
      // The Clock sysvar's unix_timestamp is the i64 at byte offset 32.
      if (Number(clock!.data.readBigInt64LE(32)) >= eta.toNumber()) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.fail(`Clock did not reach timelock ETA ${eta.toString()}`);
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
    const signature = await program.methods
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
        ...writableAccounts([timelockPda]),
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([partnerApprovedAta, corePdvAta]),
      ])
      .signers([manager])
      .rpc();
    const surplusTransaction = await confirmedTransaction(signature);
    const surplusEvents = transactionEvents(
      surplusTransaction.meta!.logMessages || []
    ).filter((event) => event.name === "fundsTransferred");
    assert.lengthOf(surplusEvents, 1);
    assert.deepEqual((surplusEvents[0].data as any).kind, {
      managerSurplus: {},
    });
    assert.isTrue((surplusEvents[0].data as any).mint.equals(approvedMint));
    assert.equal((surplusEvents[0].data as any).amount.toNumber(), 50_000);
    assert.isTrue(
      (surplusEvents[0].data as any).recipient.equals(partnerApprovedAta)
    );
    assert.isTrue(
      (surplusEvents[0].data as any).authority.equals(manager.publicKey)
    );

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
    const withdrawalSignature = await partnerExecute(
      [unapprovedMint],
      unapprovedAccounts,
      false
    );
    const withdrawalTransaction = await confirmedTransaction(
      withdrawalSignature
    );
    const withdrawalEvents = transactionEvents(
      withdrawalTransaction.meta!.logMessages || []
    ).filter((event) => event.name === "fundsTransferred");
    assert.lengthOf(withdrawalEvents, 1);
    assert.deepEqual((withdrawalEvents[0].data as any).kind, {
      walletWithdrawal: {},
    });
    assert.isTrue(
      (withdrawalEvents[0].data as any).mint.equals(unapprovedMint)
    );
    assert.equal((withdrawalEvents[0].data as any).amount.toNumber(), 30_000);
    assert.isTrue(
      (withdrawalEvents[0].data as any).recipient.equals(partnerUnapprovedAta)
    );
    assert.isTrue(
      (withdrawalEvents[0].data as any).authority.equals(partner.publicKey)
    );
    assert.equal(await tokenAmount(partnerUnapprovedAta), 30_000);
    assert.equal(await tokenAmount(mvaultUnapprovedAta), 0);

    // A no-op withdrawal must not produce a zero-value event.
    const zeroWithdrawalSignature = await partnerExecute(
      [unapprovedMint],
      unapprovedAccounts,
      false
    );
    const zeroWithdrawalTransaction = await confirmedTransaction(
      zeroWithdrawalSignature
    );
    assert.lengthOf(
      transactionEvents(
        zeroWithdrawalTransaction.meta!.logMessages || []
      ).filter((event) => event.name === "fundsTransferred"),
      0
    );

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

  it("reports the net Token-2022 amount received after transfer fees", async () => {
    const transferFeeMintKeypair = Keypair.generate();
    const transferFeeMint = transferFeeMintKeypair.publicKey;
    const mintSpace = getMintLen([ExtensionType.TransferFeeConfig]);
    const mintLamports =
      await provider.connection.getMinimumBalanceForRentExemption(mintSpace);
    const initializeMintTransaction = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: manager.publicKey,
        newAccountPubkey: transferFeeMint,
        lamports: mintLamports,
        space: mintSpace,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeTransferFeeConfigInstruction(
        transferFeeMint,
        manager.publicKey,
        manager.publicKey,
        500,
        BigInt(50_000),
        TOKEN_2022_PROGRAM_ID
      ),
      createInitializeMintInstruction(
        transferFeeMint,
        6,
        manager.publicKey,
        null,
        TOKEN_2022_PROGRAM_ID
      )
    );
    await sendAndConfirmTransaction(
      provider.connection,
      initializeMintTransaction,
      [manager, transferFeeMintKeypair]
    );

    const mvaultTransferFeeAta = await createToken2022Ata(
      transferFeeMint,
      mvault
    );
    const partnerTransferFeeAta = await createToken2022Ata(
      transferFeeMint,
      partner.publicKey
    );
    await mintTo(
      provider.connection,
      manager,
      transferFeeMint,
      mvaultTransferFeeAta,
      manager.publicKey,
      100_000,
      [],
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    const signature = await partnerExecute(
      [transferFeeMint],
      [
        readonlyAccount(transferFeeMint),
        ...writableAccounts([mvaultTransferFeeAta]),
        readonlyAccount(TOKEN_2022_PROGRAM_ID),
        ...writableAccounts([partnerTransferFeeAta]),
      ],
      false
    );
    const transaction = await confirmedTransaction(signature);
    const withdrawal = transactionEvents(
      transaction.meta!.logMessages || []
    ).find((event) => event.name === "fundsTransferred");
    assert.isDefined(withdrawal);
    assert.deepEqual((withdrawal!.data as any).kind, { walletWithdrawal: {} });
    assert.equal((withdrawal!.data as any).amount.toNumber(), 95_000);
    assert.isTrue(
      (withdrawal!.data as any).recipient.equals(partnerTransferFeeAta)
    );
    assert.equal(await tokenAmount(partnerTransferFeeAta), 95_000);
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

  it("omits unchanged carried obligations from the Executed event", async () => {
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
        ...writableAccounts([timelockPda]),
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
    assert.lengthOf(settlements, 0);
  });

  it("manager replaces stored obligations and can explicitly clear them", async () => {
    const before = await program.account.mvault.fetch(mvault);
    assert.equal(before.state[0].delta.toNumber(), 12_345);
    const pdvBalanceBefore = await tokenAmount(corePdvAta);

    const expectedSettlementCounts = [1, 1, 0, 1];
    for (const [index, delta] of [7_000, 20_000, 20_000, 0].entries()) {
      const root = createHash("sha256")
        .update(`replacement-${index}-${delta}`)
        .digest();
      const signature = await managerExecute(delta, root);
      const transaction = await confirmedTransaction(signature);
      const executed = transactionEvents(
        transaction.meta!.logMessages || []
      ).find((event) => event.name === "executed");
      assert.isDefined(executed);
      assert.lengthOf(
        (executed!.data as any).settlements,
        expectedSettlementCounts[index]
      );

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

  it("rejects a repeated manager Merkle root", async () => {
    const root = createHash("sha256")
      .update("repeated-manager-merkle-root")
      .digest();
    await managerExecute(7_500, root);

    await expectRefusal(() => managerExecute(0, root), /DuplicateMerkleRoot/);

    const afterRejectedExecution = await program.account.mvault.fetch(mvault);
    assert.lengthOf(afterRejectedExecution.state, 1);
    assert.equal(afterRejectedExecution.state[0].delta.toNumber(), 7_500);
    assert.deepEqual(Buffer.from(afterRejectedExecution.lastMerkleRoot), root);

    const clearingRoot = createHash("sha256")
      .update("clear-after-repeated-root-rejection")
      .digest();
    await managerExecute(0, clearingRoot);

    const afterClear = await program.account.mvault.fetch(mvault);
    assert.lengthOf(afterClear.state, 0);
    assert.deepEqual(Buffer.from(afterClear.lastMerkleRoot), clearingRoot);
  });

  it("lets the manager clear stored obligations for delisted suffixes", async () => {
    const suffixRequest = requestPda("suffixes");
    const requestSuffixUpdate = async (suffixes: string[]) => {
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
      await resolveRequest(suffixRequest);
    };
    const executeObligation = (
      targetSuffix: string,
      delta: number,
      label: string
    ) =>
      managerExecution(
        [
          {
            suffix: targetSuffix,
            delta: new anchor.BN(delta),
            mint: approvedMint,
          },
        ],
        createHash("sha256").update(label).digest(),
        [...writableAccounts([timelockPda]), ...managerSettlementAccounts()]
      ).rpc();

    await managerExecute(
      7_500,
      createHash("sha256").update("delisted-suffix-obligation").digest()
    );
    await requestSuffixUpdate(["fees"]);

    const delisted = await program.account.mvault.fetch(mvault);
    assert.deepEqual(delisted.allowedSuffixes, ["fees"]);
    assert.lengthOf(delisted.state, 1);
    assert.equal(delisted.state[0].suffix, suffix);
    assert.equal(delisted.state[0].delta.toNumber(), 7_500);

    await expectRefusal(
      () => executeObligation(suffix, 1, "positive-delisted-obligation"),
      /SuffixNotAllowed/
    );
    await expectRefusal(
      () => executeObligation("untracked", 0, "untracked-zero-obligation"),
      /SuffixNotAllowed/
    );

    const stillDelisted = await program.account.mvault.fetch(mvault);
    assert.lengthOf(stillDelisted.state, 1);
    assert.equal(stillDelisted.state[0].delta.toNumber(), 7_500);

    await executeObligation(suffix, 0, "clear-delisted-obligation");
    const cleared = await program.account.mvault.fetch(mvault);
    assert.deepEqual(cleared.allowedSuffixes, ["fees"]);
    assert.lengthOf(cleared.state, 0);

    await requestSuffixUpdate([suffix]);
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
      await resolveRequest(suffixRequest);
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
          ...writableAccounts([timelockPda]),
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
          ...writableAccounts([timelockPda]),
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
        ...writableAccounts([timelockPda]),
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
        ...writableAccounts([timelockPda]),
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

  it("requires the writable canonical timelock even when it is uninitialized and there is no settlement", async () => {
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    const vaultBefore = await provider.connection.getAccountInfo(mvault);
    assert.isNotNull(vaultBefore);
    const root = createHash("sha256").update("empty-manager-plan").digest();
    const invalidAccounts = [
      { description: "missing timelock", accounts: [] },
      {
        description: "wrong PDA",
        accounts: writableAccounts([wrongTimelockPda]),
      },
      {
        description: "program-owned non-timelock",
        accounts: writableAccounts([mvault]),
      },
      {
        description: "readonly timelock",
        accounts: [readonlyAccount(timelockPda)],
      },
    ];

    for (const { description, accounts } of invalidAccounts) {
      await expectManagerRefusal(
        () => managerExecution([], root, accounts).rpc(),
        description
      );
      assert.deepEqual(
        (await provider.connection.getAccountInfo(mvault))!.data,
        vaultBefore!.data
      );
      assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    }

    const signature = await managerExecution(
      [],
      root,
      writableAccounts([timelockPda])
    ).rpc();
    const transaction = await confirmedTransaction(signature);
    assert.isNull(transaction.meta!.err);
    const events = transactionEvents(transaction.meta!.logMessages || []);
    assert.lengthOf(
      events.filter((event) => event.name === "executed"),
      1
    );
    assert.lengthOf(
      events.filter((event) => event.name === "timelockRevoked"),
      0
    );
    assert.deepEqual(
      Buffer.from((await program.account.mvault.fetch(mvault)).lastMerkleRoot),
      root
    );
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
  });

  it("rejects invalid manager accounts and preserves a scheduled timelock on failure", async () => {
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      1_000
    );
    await requestTimelock(partner);
    const lockBefore = await provider.connection.getAccountInfo(timelockPda);
    const vaultBefore = await provider.connection.getAccountInfo(mvault);
    assert.isNotNull(lockBefore);
    assert.isNotNull(vaultBefore);
    const sourceBefore = await tokenAmount(mvaultApprovedAta);
    const pdvBefore = await tokenAmount(corePdvAta);
    const partnerBefore = await tokenAmount(partnerApprovedAta);
    const root = createHash("sha256").update("rejected-manager-plan").digest();
    const obligations = [
      { suffix, delta: new anchor.BN(1_000), mint: approvedMint },
    ];
    const settlement = managerSettlementAccounts(partnerApprovedAta);
    const invalidAccounts = [
      { description: "missing timelock", accounts: settlement },
      {
        description: "wrong PDA",
        accounts: [...writableAccounts([wrongTimelockPda]), ...settlement],
      },
      {
        description: "program-owned non-timelock",
        accounts: [...writableAccounts([mvault]), ...settlement],
      },
      {
        description: "readonly timelock",
        accounts: [readonlyAccount(timelockPda), ...settlement],
      },
      {
        description: "timelock after the first account",
        accounts: [
          settlement[0],
          ...writableAccounts([timelockPda]),
          ...settlement.slice(1),
        ],
      },
    ];
    const assertUnchanged = async () => {
      const lockAfter = await provider.connection.getAccountInfo(timelockPda);
      assert.isNotNull(lockAfter);
      assert.isTrue(lockAfter!.owner.equals(lockBefore!.owner));
      assert.equal(lockAfter!.lamports, lockBefore!.lamports);
      assert.deepEqual(lockAfter!.data, lockBefore!.data);
      assert.deepEqual(
        (await provider.connection.getAccountInfo(mvault))!.data,
        vaultBefore!.data
      );
      assert.equal(await tokenAmount(mvaultApprovedAta), sourceBefore);
      assert.equal(await tokenAmount(corePdvAta), pdvBefore);
      assert.equal(await tokenAmount(partnerApprovedAta), partnerBefore);
    };

    for (const { description, accounts } of invalidAccounts) {
      await expectManagerRefusal(
        () => managerExecution(obligations, root, accounts).rpc(),
        description
      );
      await assertUnchanged();
    }

    const invalidPdv = [
      ...writableAccounts([timelockPda]),
      ...settlement.slice(0, 4),
      ...writableAccounts([partnerApprovedAta]),
    ];
    const failure = await expectManagerRefusal(
      () => managerExecution(obligations, root, invalidPdv).rpc(),
      "invalid PDV after a valid timelock"
    );
    assert.match(String(failure.message), /InvalidAccount/);
    await assertUnchanged();

    const invalidReceipt = await sendFailedTransaction([
      await managerExecution(obligations, root, invalidPdv).instruction(),
    ]);
    assert.include(
      (invalidReceipt.meta!.logMessages || []).join("\n"),
      "Error Code: InvalidAccount"
    );
    await assertUnchanged();

    // Even a later instruction failure must roll back a manager execution that
    // reached the end of the program, including the close and token transfers.
    const managerInstruction = await managerExecution(obligations, root, [
      ...writableAccounts([timelockPda]),
      ...settlement,
    ]).instruction();
    const intruderBalance = await provider.connection.getBalance(
      intruder.publicKey
    );
    const failedReceipt = await sendFailedTransaction(
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        managerInstruction,
        SystemProgram.transfer({
          fromPubkey: intruder.publicKey,
          toPubkey: manager.publicKey,
          lamports: intruderBalance + 1,
        }),
      ],
      [intruder]
    );
    assert.equal((failedReceipt.meta!.err as any).InstructionError[0], 2);
    assert.include(
      failedReceipt.meta!.logMessages || [],
      `Program ${program.programId.toBase58()} success`
    );
    await assertUnchanged();

    await managerExecute(
      1_000,
      createHash("sha256").update("settle-after-manager-failure").digest()
    );
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    assert.equal(await tokenAmount(corePdvAta), pdvBefore + 1_000);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
  });

  it("closes an immature timelock during manager settlement and refunds its rent", async () => {
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      5_000
    );
    const pdvBefore = await tokenAmount(corePdvAta);
    const partnerBefore = await tokenAmount(partnerApprovedAta);
    const mvaultLamportsBefore = await provider.connection.getBalance(mvault);
    const rent = await provider.connection.getMinimumBalanceForRentExemption(
      48
    );
    const root = createHash("sha256").update("immature-manager-close").digest();
    const scheduleInstruction = await program.methods
      .requestTimelock()
      .accounts({
        timelock: timelockPda,
        mvault,
        authority: partner.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .instruction();

    // Scheduling and execution in one transaction use the same Clock value.
    const signature = await managerExecution(
      [{ suffix, delta: new anchor.BN(1_500), mint: approvedMint }],
      root,
      [
        ...writableAccounts([timelockPda]),
        ...managerSettlementAccounts(partnerApprovedAta),
      ]
    )
      .preInstructions([scheduleInstruction])
      .signers([partner])
      .rpc();
    const transaction = await confirmedTransaction(signature);
    assert.isNull(transaction.meta!.err);
    const events = transactionEvents(transaction.meta!.logMessages || []);
    const scheduled = events.filter(
      (event) => event.name === "timelockScheduled"
    );
    const executed = events.filter((event) => event.name === "executed");
    const revoked = events.filter((event) => event.name === "timelockRevoked");
    assert.lengthOf(scheduled, 1);
    assert.lengthOf(executed, 1);
    assert.lengthOf(revoked, 1);
    assert.isTrue(
      (scheduled[0].data as any).authority.equals(partner.publicKey)
    );
    assert.isAbove(
      (scheduled[0].data as any).eta.toNumber(),
      (executed[0].data as any).timestamp.toNumber()
    );
    assert.isTrue((revoked[0].data as any).authority.equals(manager.publicKey));
    assertManagerRefund(
      transaction.meta!,
      rent,
      (await provider.connection.getBalance(mvault)) - mvaultLamportsBefore
    );
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    assert.equal(await tokenAmount(corePdvAta), pdvBefore + 1_500);
    assert.equal(await tokenAmount(partnerApprovedAta), partnerBefore + 3_500);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    const vault = await program.account.mvault.fetch(mvault);
    assert.lengthOf(vault.state, 0);
    assert.deepEqual(Buffer.from(vault.lastMerkleRoot), root);
  });

  it("closes a matured timelock and requires a fresh request for wallet withdrawal", async () => {
    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      6_000
    );
    await requestTimelock(partner);
    const scheduled = await program.account.timelock.fetch(timelockPda);
    const lockBefore = await provider.connection.getAccountInfo(timelockPda);
    assert.isNotNull(lockBefore);
    await waitForTimelock(scheduled.eta);

    const pdvBefore = await tokenAmount(corePdvAta);
    const partnerBefore = await tokenAmount(partnerApprovedAta);
    const mvaultLamportsBefore = await provider.connection.getBalance(mvault);
    const root = createHash("sha256").update("mature-manager-close").digest();
    const signature = await managerExecute(2_000, root, partnerApprovedAta);
    const transaction = await confirmedTransaction(signature);
    assert.isNull(transaction.meta!.err);
    const events = transactionEvents(transaction.meta!.logMessages || []);
    const executed = events.filter((event) => event.name === "executed");
    const revoked = events.filter((event) => event.name === "timelockRevoked");
    assert.lengthOf(executed, 1);
    assert.lengthOf(revoked, 1);
    assert.isAtLeast(
      (executed[0].data as any).timestamp.toNumber(),
      scheduled.eta.toNumber()
    );
    assert.isTrue((revoked[0].data as any).authority.equals(manager.publicKey));
    assertManagerRefund(
      transaction.meta!,
      lockBefore!.lamports,
      (await provider.connection.getBalance(mvault)) - mvaultLamportsBefore
    );
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
    assert.equal(await tokenAmount(corePdvAta), pdvBefore + 2_000);
    assert.equal(await tokenAmount(partnerApprovedAta), partnerBefore + 4_000);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    const vault = await program.account.mvault.fetch(mvault);
    assert.lengthOf(vault.state, 0);
    assert.deepEqual(Buffer.from(vault.lastMerkleRoot), root);

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      700
    );
    const walletAccounts = [
      readonlyAccount(approvedMint),
      ...writableAccounts([mvaultApprovedAta]),
      readonlyAccount(TOKEN_PROGRAM_ID),
      ...writableAccounts([partnerApprovedAta]),
    ];
    await expectRefusal(
      () => partnerExecute([approvedMint], walletAccounts, true),
      /TimelockNotScheduled/
    );
    assert.equal(await tokenAmount(mvaultApprovedAta), 700);
    assert.equal(await tokenAmount(partnerApprovedAta), partnerBefore + 4_000);

    await requestTimelock(partner);
    const freshTimelock = await program.account.timelock.fetch(timelockPda);
    assert.isTrue(freshTimelock.authority.equals(partner.publicKey));
    await waitForTimelock(freshTimelock.eta);
    await partnerExecute([approvedMint], walletAccounts, true);
    assert.equal(await tokenAmount(partnerApprovedAta), partnerBefore + 4_700);
    assert.equal(await tokenAmount(mvaultApprovedAta), 0);
    assert.isNull(await provider.connection.getAccountInfo(timelockPda));
  });

  it("settles listed mints while preserving obligations for a delisted mint", async () => {
    assert.lengthOf((await program.account.mvault.fetch(mvault)).state, 0);
    const delistedDebt = 12_345;
    await managerExecute(
      delistedDebt,
      createHash("sha256").update("create-delisted-debt").digest()
    );

    const listedMint = await createMint(
      provider.connection,
      manager,
      manager.publicKey,
      null,
      6
    );
    await core.methods
      .updateWhitelistedTokenMint({ add: {} }, listedMint)
      .accounts({
        config,
        authority: ADMIN_KEYPAIR.publicKey,
        mint: listedMint,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();

    const listedVaultAta = await createAta(listedMint, mvault);
    const corePartnerKey = derivedCorePartnerKey(PARTNER_ID, suffix);
    const [corePdv] = PublicKey.findProgramAddressSync(
      [Buffer.from("partner_deposit_vault"), corePartnerKey],
      core.programId
    );
    const listedPdvAta = await createAta(listedMint, corePdv);
    await mintTo(
      provider.connection,
      manager,
      listedMint,
      listedVaultAta,
      manager.publicKey,
      1_000
    );

    await core.methods
      .updateWhitelistedTokenMint({ remove: {} }, approvedMint)
      .accounts({
        config,
        authority: ADMIN_KEYPAIR.publicKey,
        mint: null,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();

    assert.isFalse(
      (await core.account.config.fetch(config)).whitelistedTokenMints.some(
        (mint) => mint.equals(approvedMint)
      )
    );
    const listedPdvBefore = await tokenAmount(listedPdvAta);
    const managerRoot = createHash("sha256")
      .update("settle-listed-mint-only")
      .digest();
    await managerExecution(
      [
        { suffix, delta: new anchor.BN(0), mint: approvedMint },
        { suffix, delta: new anchor.BN(1_000), mint: listedMint },
      ],
      managerRoot,
      [
        ...writableAccounts([timelockPda]),
        readonlyAccount(listedMint),
        ...writableAccounts([listedVaultAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([listedVaultAta, listedPdvAta]),
      ]
    ).rpc();

    const afterManager = await program.account.mvault.fetch(mvault);
    assert.lengthOf(afterManager.state, 1);
    assert.isTrue(afterManager.state[0].mint.equals(approvedMint));
    assert.equal(afterManager.state[0].delta.toNumber(), delistedDebt);
    assert.equal(await tokenAmount(listedPdvAta), listedPdvBefore + 1_000);
    assert.equal(await tokenAmount(listedVaultAta), 0);

    await mintTo(
      provider.connection,
      manager,
      approvedMint,
      mvaultApprovedAta,
      manager.publicKey,
      20_000
    );
    const partnerBalanceBefore = await tokenAmount(partnerApprovedAta);
    await partnerExecute(
      [approvedMint],
      [
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([partnerApprovedAta]),
      ]
    );
    assert.equal(await tokenAmount(mvaultApprovedAta), delistedDebt);
    assert.equal(
      (await tokenAmount(partnerApprovedAta)) - partnerBalanceBefore,
      20_000 - delistedDebt
    );

    await core.methods
      .updateWhitelistedTokenMint({ add: {} }, approvedMint)
      .accounts({
        config,
        authority: ADMIN_KEYPAIR.publicKey,
        mint: approvedMint,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    const oldPdvBefore = await tokenAmount(corePdvAta);
    const settleOldRoot = createHash("sha256")
      .update("settle-relisted-mint")
      .digest();
    await managerExecution(
      [{ suffix, delta: new anchor.BN(delistedDebt), mint: approvedMint }],
      settleOldRoot,
      [
        ...writableAccounts([timelockPda]),
        readonlyAccount(approvedMint),
        ...writableAccounts([mvaultApprovedAta]),
        readonlyAccount(TOKEN_PROGRAM_ID),
        ...writableAccounts([mvaultApprovedAta, corePdvAta]),
      ]
    ).rpc();
    assert.lengthOf((await program.account.mvault.fetch(mvault)).state, 0);
    assert.equal(await tokenAmount(corePdvAta), oldPdvBefore + delistedDebt);

    await core.methods
      .updateWhitelistedTokenMint({ remove: {} }, listedMint)
      .accounts({
        config,
        authority: ADMIN_KEYPAIR.publicKey,
        mint: null,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
  });

  it("lets the Core admin request a timelock duration change for wallet approval", async () => {
    const request = requestPda("timelock_duration");
    const originalDuration = (await program.account.mvault.fetch(mvault))
      .timelockDuration;
    const updatedDuration = originalDuration.clone().addn(5);

    await expectRefusal(
      () => requestTimelockDurationUpdate(updatedDuration, partner),
      /Unauthorized/
    );
    await expectRefusal(
      () => requestTimelockDurationUpdate(new anchor.BN(-1)),
      /InvalidTimelockDuration/
    );
    assert.isNull(await provider.connection.getAccountInfo(request));

    await requestTimelockDurationUpdate(updatedDuration);
    const pendingRequest = await program.account.request.fetch(request);
    assert.isTrue(pendingRequest.requestedByAdmin);

    await expectRefusal(() => resolveRequest(request, manager), /Unauthorized/);
    assert.equal(
      (await program.account.mvault.fetch(mvault)).timelockDuration.toString(),
      originalDuration.toString()
    );

    await resolveRequest(request, partner);
    assert.equal(
      (await program.account.mvault.fetch(mvault)).timelockDuration.toString(),
      updatedDuration.toString()
    );

    await requestTimelockDurationUpdate(originalDuration);
    await resolveRequest(request, partner);
    assert.equal(
      (await program.account.mvault.fetch(mvault)).timelockDuration.toString(),
      originalDuration.toString()
    );
  });

  it("rejects approval when a request is replaced at the same PDA", async () => {
    const walletRequest = requestPda("wallets");
    const walletsBefore = (await program.account.mvault.fetch(mvault))
      .whitelistedWallets;

    await program.methods
      .updateWhitelistedWallets([partner.publicKey, partner2.publicKey])
      .accounts({
        config,
        mvault,
        request: walletRequest,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    const reviewedHash = await requestContentHash(walletRequest);

    const revokeInstruction = await program.methods
      .revokeRequest()
      .accounts({
        request: walletRequest,
        mvault,
        config,
        admin: ADMIN_KEYPAIR.publicKey,
      } as any)
      .instruction();
    const replacementInstruction = await program.methods
      .updateWhitelistedWallets([partner.publicKey, manager.publicKey])
      .accounts({
        config,
        mvault,
        request: walletRequest,
        authority: ADMIN_KEYPAIR.publicKey,
        systemProgram: SystemProgram.programId,
      } as any)
      .instruction();
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        revokeInstruction,
        replacementInstruction
      ),
      [ADMIN_KEYPAIR]
    );

    assert.notDeepEqual(await requestContentHash(walletRequest), reviewedHash);
    await expectRefusal(
      () => resolveRequest(walletRequest, partner, reviewedHash),
      /RequestHashMismatch/
    );
    assert.deepEqual(
      (await program.account.mvault.fetch(mvault)).whitelistedWallets,
      walletsBefore
    );

    await program.methods
      .revokeRequest()
      .accounts({
        request: walletRequest,
        mvault,
        config,
        admin: ADMIN_KEYPAIR.publicKey,
      } as any)
      .signers([ADMIN_KEYPAIR])
      .rpc();
    assert.isNull(await provider.connection.getAccountInfo(walletRequest));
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
      () => resolveRequest(adminRequest, manager),
      /Unauthorized/
    );

    await resolveRequest(adminRequest);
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
    await resolveRequest(walletRequest, ADMIN_KEYPAIR);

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
    await resolveRequest(addManagerWalletRequest);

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
      () => resolveRequest(removeExecutorRequest, ADMIN_KEYPAIR),
      /Unauthorized/
    );
    await resolveRequest(removeExecutorRequest);
    assert.deepEqual(
      (await program.account.mvault.fetch(mvault)).whitelistedWallets,
      [partner2.publicKey]
    );
  });
});
