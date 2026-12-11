/**
 * Publishing evidence-chain heads on devnet, and reading them back.
 *
 * The agent signs an SPL Memo `kept:anchor v1 run=<n> at=<time> head=<sha256>` every 15 minutes or so. The chain
 * (data/anchors.jsonl) is only as good as its last published head: a head on chain, with the block time
 * Solana gave it, fixes every raw response of every run up to it. Files fabricated later cannot be added to
 * those runs, and a rewritten chain cannot be re-published with an earlier block time.
 */
import * as multisig from "@sqds/multisig";
import { PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { connection, keyFor, MEMO_PROGRAM_ID, type SquadsState } from "./squads.ts";
import { anchorMemo, parseAnchorMemo, type AnchorLine } from "../anchor.ts";

/** How long after a run its head must be on chain for the run to count as anchored. */
export const ANCHOR_LAG_MS = 3600_000;

export async function publishAnchor(l: AnchorLine): Promise<string> {
  const conn = await connection();
  const agent = keyFor("agent");
  const tx = new Transaction().add(
    new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: agent.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(anchorMemo(l), "utf8") }),
  );
  return sendAndConfirmTransaction(conn, tx, [agent]);
}

export interface PublishedAnchor { run: number; at: string; head: string; sig: string; blockTime: number }

export const agentKeyOf = (s: SquadsState) => s.members.find((m) => /agent/i.test(m.role))?.pubkey;

/** The multisig's members as the chain has them (pubkeys). */
export async function multisigMembers(addr: string): Promise<string[]> {
  const ms = await multisig.accounts.Multisig.fromAccountAddress(await connection(), new PublicKey(addr));
  return ms.members.map((m: any) => m.key.toBase58());
}

/** Retry a devnet read that public RPC rate-limits (429), with backoff; other errors are thrown at once. */
export async function withRetry<T>(f: () => Promise<T>, tries = 6, waitMs = 1500): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i + 1 >= tries || !/429|too many requests|rate limit/i.test(String((e as Error)?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, waitMs * 2 ** i));
    }
  }
}

/**
 * Every kept:anchor memo the given key signed on devnet (all of its transactions, newest first, paged).
 * Given `since` / `until`, only heads for runs collected in that window are read: the memo text in the
 * signature list says which run a head is for, and only those transactions are fetched, one at a time and
 * paced (public devnet rate-limits getTransaction hard), to check that the key signed them. A check of one
 * daily period then reads about a hundred transactions, however long the agent has been running.
 */
export async function publishedAnchors(signer: string, opts: { since?: number; until?: number; maxTx?: number } = {}): Promise<PublishedAnchor[]> {
  const conn = await connection();
  const maxTx = opts.maxTx ?? 50_000;
  const sigs: Awaited<ReturnType<typeof conn.getSignaturesForAddress>> = [];
  for (let before: string | undefined; sigs.length < maxTx; ) {
    const page = await withRetry(() => conn.getSignaturesForAddress(new PublicKey(signer), { limit: 1000, before }));
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page.at(-1)!.signature;
  }
  // The signature list carries the memo as "[len] text"; a memo that is not a head for a run in range is skipped.
  const inRange = (at: string) => (opts.since === undefined || Date.parse(at) >= opts.since) && (opts.until === undefined || Date.parse(at) <= opts.until);
  const claimed = sigs.filter((s) => !s.err && s.memo?.includes("kept:anchor")).map((s) => ({ s, a: parseAnchorMemo(s.memo!.replace(/^\[\d+\]\s*/, "")) }));
  // Past `until`, the first heads published still count (a period whose closing head came late). Three, in
  // case someone else's transaction names the key with a memo of its own: the signer check drops those.
  const after = claimed.filter((c) => c.a && opts.until !== undefined && Date.parse(c.a.at) > opts.until).sort((x, y) => x.a!.run - y.a!.run);
  const extra = new Set(after.slice(0, 3).map((c) => c.s.signature));
  const wanted = claimed.filter((c) => !c.a || inRange(c.a.at) || extra.has(c.s.signature)).map((c) => c.s);
  const out: PublishedAnchor[] = [];
  for (const [i, s] of wanted.entries()) {
    if (i) await new Promise((r) => setTimeout(r, 200));
    const tx = await withRetry(() => conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }));
    if (!tx || tx.meta?.err || !tx.blockTime) continue;
    // The key must have signed it: anyone can name an address in a transaction, only its holder can sign.
    if (!tx.transaction.message.accountKeys.some((k) => k.pubkey.toBase58() === signer && k.signer)) continue;
    for (const ix of tx.transaction.message.instructions) {
      if (!ix.programId.equals(MEMO_PROGRAM_ID) || !("parsed" in ix)) continue;
      const a = parseAnchorMemo(String(ix.parsed));
      if (a && (inRange(a.at) || extra.has(s.signature))) out.push({ ...a, sig: s.signature, blockTime: tx.blockTime * 1000 });
    }
  }
  return out.sort((a, b) => a.run - b.run);
}

/**
 * Pure: check a chain against published heads. Every head the key ever published for a run up to the
 * chain's last must be the chain's head at that run: a run number the chain lacks, or a different head,
 * is a conflict (a rebuilt or renumbered chain). Heads for later runs are from after this copy was made.
 * A run counts as anchored when some published head at or after it landed within ANCHOR_LAG_MS of the
 * run's time, which the chain ties to its files' names. Given the period's end, every head published
 * for a run collected before end + lag must be in the chain, and one at or after the end must match.
 */
export function checkAgainstPublished(lines: AnchorLine[], published: PublishedAnchor[], periodEnd?: number) {
  const byRun = new Map(lines.map((l) => [l.run, l]));
  const maxRun = lines.at(-1)?.run ?? 0;
  // A head published for a run up to periodEnd + the lag must be in the chain: a copy cut short before it
  // (and topped with a head of its own) would otherwise never be compared with the honest one.
  const mustReach = periodEnd === undefined ? -Infinity : periodEnd + ANCHOR_LAG_MS;
  const conflicts = published.filter((p) =>
    p.run <= maxRun || Date.parse(p.at) < mustReach ? byRun.get(p.run)?.head !== p.head || byRun.get(p.run)?.at !== p.at : false,
  );
  /** Some published head that the chain matches was collected at or after the period's end. */
  const reachesEnd = periodEnd === undefined || published.some((p) => byRun.get(p.run)?.head === p.head && Date.parse(p.at) >= periodEnd);
  const anchored = (run: number) => {
    const l = byRun.get(run);
    if (!l) return false;
    return published.some((p) => p.run >= run && byRun.get(p.run)?.head === p.head && p.blockTime <= Date.parse(l.at) + ANCHOR_LAG_MS);
  };
  return { conflicts, anchored, reachesEnd };
}
