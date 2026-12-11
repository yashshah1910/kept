/**
 * Squads v4 on devnet. The agent is a multisig member with Initiate permission
 * only: it can create a vault transaction and its proposal, never vote or execute.
 * Two human approvers (threshold 2) hold Vote and Execute.
 *
 * Keys are devnet test keys generated into ./keys (gitignored). Nothing here
 * touches mainnet: SQUADS_RPC_URL must contain "devnet" or the code refuses to run.
 */
import * as multisig from "@sqds/multisig";
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, createMint, createTransferCheckedInstruction, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo, getAccount,
} from "@solana/spl-token";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, ROOT } from "../env.ts";

const { Permission, Permissions } = multisig.types;
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const USDC_DECIMALS = 6;
const KEY_DIR = join(ROOT, "keys");
const STATE = join(DATA_DIR, "squads-devnet.json");

export interface SquadsState {
  cluster: "devnet";
  programId: string;
  multisig: string;
  vault: string;
  vaultIndex: number;
  threshold: number;
  members: { role: string; pubkey: string; permissions: string[] }[];
  usdcMint: string;
  usdcLabel: string;
  vaultAta: string;
  payee: string;
  payeeAta: string;
  createdAt: string;
}

/** Devnet's genesis hash. The URL check is a first filter; the genesis hash is the real proof of network. */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
let verified: Connection | undefined;

export async function connection(): Promise<Connection> {
  if (verified) return verified;
  const url = process.env.SQUADS_RPC_URL || "https://api.devnet.solana.com";
  if (!/devnet/i.test(url)) throw new Error(`Refusing to run: SQUADS_RPC_URL must be a devnet endpoint (got a non-devnet URL).`);
  const conn = new Connection(url, "confirmed");
  const genesis = await conn.getGenesisHash();
  if (genesis !== DEVNET_GENESIS) throw new Error(`Refusing to run: SQUADS_RPC_URL is not devnet (genesis hash ${genesis}).`);
  return (verified = conn);
}

/**
 * Look on chain for a vault transaction whose memo names this period, so a crash between proposing and
 * writing the local ledger (or a wiped data folder) cannot produce a second payment for the same period.
 */
/**
 * Every vault transaction (index and memo) among the multisig's last `lookback` that pays a period of this
 * mandate overlapping [start, end): one per period, and none overlapping, or the same days could be paid twice.
 */
export async function overlappingOnChain(s: SquadsState, mandateId: string, start: number, end: number, lookback = 500): Promise<Array<{ index: string; memo: string }>> {
  const conn = await connection();
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, new PublicKey(s.multisig));
  const last = BigInt(ms.transactionIndex.toString());
  const out: Array<{ index: string; memo: string }> = [];
  for (let i = last; i > 0n && last - i < BigInt(lookback); i--) {
    const memo = await memoOf(s, i);
    const p = memo ? /^kept:v1 ([^:\s]+):(\S+)\/(\S+) /.exec(memo) : null;
    if (p && p[1] === mandateId && Date.parse(p[2]) < end && Date.parse(p[3]) > start) out.push({ index: i.toString(), memo: memo! });
  }
  return out;
}

export async function findPeriodOnChain(s: SquadsState, periodId: string, lookback = 100): Promise<string | null> {
  const conn = await connection();
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, new PublicKey(s.multisig));
  const last = BigInt(ms.transactionIndex.toString());
  const needle = `kept:v1 ${periodId} `;
  for (let i = last; i > 0n && last - i < BigInt(lookback); i--) {
    if ((await memoOf(s, i))?.startsWith(needle)) return i.toString();
  }
  return null;
}

export interface VaultTxContents {
  memo: string | null;
  /** Every SPL Token transferChecked in the transaction, decoded. */
  transfers: Array<{ source: string; mint: string; destination: string; authority: string; amount: bigint; decimals: number }>;
  /** Instructions that are neither a memo nor a transferChecked (a payment should have none). */
  other: number;
}

/** Decode a vault transaction's instructions, or null if there is none at that index. */
export async function vaultTxOf(s: SquadsState, index: bigint): Promise<VaultTxContents | null> {
  const conn = await connection();
  const [pda] = multisig.getTransactionPda({ multisigPda: new PublicKey(s.multisig), index });
  let tx: multisig.accounts.VaultTransaction;
  try {
    tx = await multisig.accounts.VaultTransaction.fromAccountAddress(conn, pda);
  } catch {
    return null;
  }
  const keys = tx.message.accountKeys;
  const out: VaultTxContents = { memo: null, transfers: [], other: 0 };
  for (const ix of tx.message.instructions) {
    const prog = keys[ix.programIdIndex];
    const data = Buffer.from(ix.data);
    const acc = [...ix.accountIndexes].map((i) => keys[i]?.toBase58() ?? "?");
    if (prog?.equals(MEMO_PROGRAM_ID)) out.memo = data.toString("utf8");
    // SPL Token instruction 12 = TransferChecked: u64 amount, u8 decimals; accounts source, mint, destination, authority.
    else if (prog?.equals(TOKEN_PROGRAM_ID) && data[0] === 12 && data.length >= 10)
      out.transfers.push({ source: acc[0], mint: acc[1], destination: acc[2], authority: acc[3], amount: data.readBigUInt64LE(1), decimals: data[9] });
    else out.other++;
  }
  return out;
}

/** The SPL memo inside a vault transaction, or null (config transaction, closed, or no memo). */
export async function memoOf(s: SquadsState, index: bigint): Promise<string | null> {
  return (await vaultTxOf(s, index))?.memo ?? null;
}

export function loadOrCreateKey(name: string): Keypair {
  mkdirSync(KEY_DIR, { recursive: true });
  const p = join(KEY_DIR, `${name}.json`);
  if (existsSync(p)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
  const k = Keypair.generate();
  writeFileSync(p, JSON.stringify([...k.secretKey]), { mode: 0o600 });
  return k;
}

const KEY_FILES = { approverA: "approver-a-devnet", approverB: "approver-b-devnet", agent: "agent-devnet", payee: "mm-payee-devnet" } as const;

/**
 * Load one role's key and nothing else. The agent's code path (proposePayment) reads only the agent key, so
 * the process that proposes never holds an approver key. On this devnet demo all keys sit in ./keys on one
 * machine; for real use the two approvers are separate people's wallets (for example in the Squads app).
 */
export const keyFor = (role: keyof typeof KEY_FILES) => loadOrCreateKey(KEY_FILES[role]);

/** All four devnet keys: only for `npm run squads -- setup | keys`. */
export const keys = () => ({
  /** Pays for setup and is approver A. Fund this one from https://faucet.solana.com. */
  approverA: loadOrCreateKey("approver-a-devnet"),
  approverB: loadOrCreateKey("approver-b-devnet"),
  agent: loadOrCreateKey("agent-devnet"),
  payee: loadOrCreateKey("mm-payee-devnet"),
});

export function loadState(dir?: string): SquadsState | null {
  const p = dir ? join(dir, "squads-devnet.json") : STATE;
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}

export const explorer = (kind: "tx" | "address", id: string) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;

async function transferSol(conn: Connection, from: Keypair, to: PublicKey, sol: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
  return sendAndConfirmTransaction(conn, tx, [from]);
}

/** One-time devnet setup: test USDC mint, 2-of-2 human multisig plus an Initiate-only agent, funded vault. */
export async function setup(log = console.log): Promise<SquadsState> {
  const existing = loadState();
  if (existing) {
    log(`Squads devnet multisig already set up: ${existing.multisig}`);
    return existing;
  }
  const conn = await connection();
  const k = keys();
  const bal = await conn.getBalance(k.approverA.publicKey);
  if (bal < 0.3 * LAMPORTS_PER_SOL) {
    throw new Error(
      `Approver A needs about 0.5 devnet SOL to pay for setup.\n` +
        `  Address: ${k.approverA.publicKey.toBase58()}\n` +
        `  Fund it at https://faucet.solana.com (network: devnet), then run this again.`,
    );
  }
  log("Funding the agent and approver B with a little devnet SOL for fees…");
  if ((await conn.getBalance(k.agent.publicKey)) < 0.05 * LAMPORTS_PER_SOL) await transferSol(conn, k.approverA, k.agent.publicKey, 0.1);
  if ((await conn.getBalance(k.approverB.publicKey)) < 0.01 * LAMPORTS_PER_SOL) await transferSol(conn, k.approverA, k.approverB.publicKey, 0.02);

  log("Creating the test USDC mint (6 decimals, devnet only)…");
  const mint = await createMint(conn, k.approverA, k.approverA.publicKey, null, USDC_DECIMALS);

  log("Creating the Squads v4 multisig…");
  const programConfigPda = multisig.getProgramConfigPda({})[0];
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, programConfigPda);
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const members = [
    { key: k.approverA.publicKey, permissions: Permissions.fromPermissions([Permission.Vote, Permission.Execute]) },
    { key: k.approverB.publicKey, permissions: Permissions.fromPermissions([Permission.Vote, Permission.Execute]) },
    { key: k.agent.publicKey, permissions: Permissions.fromPermissions([Permission.Initiate]) },
  ];
  const sig = await multisig.rpc.multisigCreateV2({
    connection: conn,
    treasury: programConfig.treasury,
    createKey,
    creator: k.approverA,
    multisigPda,
    configAuthority: null,
    threshold: 2,
    members,
    timeLock: 0,
    rentCollector: null,
    memo: "Kept: market-maker retainer vault (devnet demo)",
    sendOptions: { skipPreflight: false },
  });
  await conn.confirmTransaction(sig, "confirmed");
  const [vault] = multisig.getVaultPda({ multisigPda, index: 0 });

  log("Funding the vault with test USDC and opening the payee's token account…");
  const vaultAta = await getOrCreateAssociatedTokenAccount(conn, k.approverA, mint, vault, true);
  await mintTo(conn, k.approverA, mint, vaultAta.address, k.approverA, 5_000n * 10n ** BigInt(USDC_DECIMALS));
  const payeeAta = await getOrCreateAssociatedTokenAccount(conn, k.approverA, mint, k.payee.publicKey);

  const state: SquadsState = {
    cluster: "devnet",
    programId: multisig.PROGRAM_ID.toBase58(),
    multisig: multisigPda.toBase58(),
    vault: vault.toBase58(),
    vaultIndex: 0,
    threshold: 2,
    members: [
      { role: "approver A (human)", pubkey: k.approverA.publicKey.toBase58(), permissions: ["Vote", "Execute"] },
      { role: "approver B (human)", pubkey: k.approverB.publicKey.toBase58(), permissions: ["Vote", "Execute"] },
      { role: "Kept agent", pubkey: k.agent.publicKey.toBase58(), permissions: ["Initiate"] },
    ],
    usdcMint: mint.toBase58(),
    usdcLabel: "Kept test USDC (devnet, no value)",
    vaultAta: vaultAta.address.toBase58(),
    payee: k.payee.publicKey.toBase58(),
    payeeAta: payeeAta.address.toBase58(),
    createdAt: new Date().toISOString(),
  };
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  log(`Multisig ${state.multisig}\n  ${explorer("address", state.multisig)}`);
  return state;
}

/** The instructions the vault will run: USDC transferChecked to the payee, then a memo carrying the report hash. */
export function paymentInstructions(s: SquadsState, amountMicro: bigint, memo: string): TransactionInstruction[] {
  const vault = new PublicKey(s.vault);
  return [
    createTransferCheckedInstruction(new PublicKey(s.vaultAta), new PublicKey(s.usdcMint), new PublicKey(s.payeeAta), vault, amountMicro, USDC_DECIMALS),
    new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(memo, "utf8") }),
  ];
}

export interface Proposed { transactionIndex: string; createSig: string; proposalSig: string; proposal: string; transaction: string }

/**
 * Pure: one transaction that creates the vault transaction and its proposal together. Sent as one, the
 * two land or fail together, so a crash or a rate limit between them cannot leave a vault transaction
 * with no proposal (which no human could approve, and which would block the period).
 */
export function proposalTransaction(s: SquadsState, agent: PublicKey, transactionIndex: bigint, blockhash: string, amountMicro: bigint, memo: string): Transaction {
  const multisigPda = new PublicKey(s.multisig);
  const message = new TransactionMessage({ payerKey: new PublicKey(s.vault), recentBlockhash: blockhash, instructions: paymentInstructions(s, amountMicro, memo) });
  const tx = new Transaction({ feePayer: agent, recentBlockhash: blockhash });
  tx.add(
    multisig.instructions.vaultTransactionCreate({ multisigPda, transactionIndex, creator: agent, vaultIndex: s.vaultIndex, ephemeralSigners: 0, transactionMessage: message, memo: memo.slice(0, 120) }),
    multisig.instructions.proposalCreate({ multisigPda, creator: agent, transactionIndex }),
  );
  return tx;
}

/** Agent-signed: create the vault transaction and its proposal, in one transaction. Needs only Initiate permission. */
export async function proposePayment(s: SquadsState, amountMicro: bigint, memo: string): Promise<Proposed> {
  const conn = await connection();
  const agent = keyFor("agent");
  const multisigPda = new PublicKey(s.multisig);
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda);
  const transactionIndex = BigInt(ms.transactionIndex.toString()) + 1n;
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = proposalTransaction(s, agent.publicKey, transactionIndex, blockhash, amountMicro, memo);
  const sig = await sendAndConfirmTransaction(conn, tx, [agent], { commitment: "confirmed" });
  const [proposal] = multisig.getProposalPda({ multisigPda, transactionIndex });
  const [transaction] = multisig.getTransactionPda({ multisigPda, index: transactionIndex });
  return { transactionIndex: transactionIndex.toString(), createSig: sig, proposalSig: sig, proposal: proposal.toBase58(), transaction: transaction.toBase58() };
}

/**
 * For a vault transaction found on chain by its memo (a run that stopped before recording it): make sure
 * it has a proposal, creating one if a proposal made before proposals were atomic never landed.
 */
export async function ensureProposal(s: SquadsState, transactionIndex: bigint): Promise<{ proposal: string; created?: string }> {
  const conn = await connection();
  const multisigPda = new PublicKey(s.multisig);
  const [proposal] = multisig.getProposalPda({ multisigPda, transactionIndex });
  if (await conn.getAccountInfo(proposal)) return { proposal: proposal.toBase58() };
  const agent = keyFor("agent");
  const created = await multisig.rpc.proposalCreate({ connection: conn, feePayer: agent, creator: agent, multisigPda, transactionIndex });
  await conn.confirmTransaction(created, "confirmed");
  return { proposal: proposal.toBase58(), created };
}

export type Signer = "a" | "b" | "agent";

/** Human approval. Called with "agent" it demonstrates that the agent's vote is refused on chain. */
export async function approve(s: SquadsState, index: bigint, who: Signer): Promise<string> {
  const conn = await connection();
  const member = keyFor(who === "a" ? "approverA" : who === "b" ? "approverB" : "agent");
  const sig = await multisig.rpc.proposalApprove({ connection: conn, feePayer: member, member, multisigPda: new PublicKey(s.multisig), transactionIndex: index, memo: "Kept settlement approval" });
  await conn.confirmTransaction(sig, "confirmed");
  return sig;
}

export async function execute(s: SquadsState, index: bigint): Promise<string> {
  const conn = await connection();
  const approverA = keyFor("approverA");
  const sig = await multisig.rpc.vaultTransactionExecute({ connection: conn, feePayer: approverA, multisigPda: new PublicKey(s.multisig), transactionIndex: index, member: approverA.publicKey });
  await conn.confirmTransaction(sig, "confirmed");
  return sig;
}

export async function proposalStatus(s: SquadsState, index: bigint): Promise<{ status: string; approved: string[] }> {
  const conn = await connection();
  const [pda] = multisig.getProposalPda({ multisigPda: new PublicKey(s.multisig), transactionIndex: index });
  const p = await multisig.accounts.Proposal.fromAccountAddress(conn, pda);
  return { status: p.status.__kind, approved: p.approved.map((x) => x.toBase58()) };
}

export async function balances(s: SquadsState) {
  const conn = await connection();
  const v = await getAccount(conn, new PublicKey(s.vaultAta));
  const p = await getAccount(conn, new PublicKey(s.payeeAta));
  return { vault: v.amount, payee: p.amount };
}

export const ataOf = (mint: string, owner: string) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true).toBase58();
