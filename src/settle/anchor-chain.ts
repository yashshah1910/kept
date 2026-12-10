/**
 * Publishing evidence-chain heads on devnet, and reading them back.
 *
 * The agent signs an SPL Memo `kept:anchor v1 run=<n> at=<time> head=<sha256>` about once an hour. The chain
 * (data/anchors.jsonl) is only as good as its last published head: a head on chain, with the block time
 * Solana gave it, fixes every raw response of every run up to it. Files fabricated later cannot be added to
 * those runs, and a rewritten chain cannot be re-published with an earlier block time.
 */
import { PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { connection, keyFor, MEMO_PROGRAM_ID, type SquadsState } from "./squads.ts";
import { anchorMemo, parseAnchorMemo, type AnchorLine } from "../anchor.ts";

/** How long after a run its head must be on chain for the run to count as anchored. */
export const ANCHOR_LAG_MS = 2 * 3600_000;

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

/** Every kept:anchor memo the given key signed on devnet (newest `limit` of its transactions). */
export async function publishedAnchors(signer: string, limit = 1000): Promise<PublishedAnchor[]> {
  const conn = await connection();
  const sigs = await conn.getSignaturesForAddress(new PublicKey(signer), { limit });
  const out: PublishedAnchor[] = [];
  for (const s of sigs) {
    if (s.err || !s.memo?.includes("kept:anchor")) continue;
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
    if (!tx || tx.meta?.err || !tx.blockTime) continue;
    // The key must have signed it: anyone can name an address in a transaction, only its holder can sign.
    if (!tx.transaction.message.accountKeys.some((k) => k.pubkey.toBase58() === signer && k.signer)) continue;
    for (const ix of tx.transaction.message.instructions) {
      if (!ix.programId.equals(MEMO_PROGRAM_ID) || !("parsed" in ix)) continue;
      const a = parseAnchorMemo(String(ix.parsed));
      if (a) out.push({ ...a, sig: s.signature, blockTime: tx.blockTime * 1000 });
    }
  }
  return out.sort((a, b) => a.run - b.run);
}

/**
 * Pure: check a chain against published heads. A published head must equal the chain's head at that run.
 * A run counts as anchored when some published head at or after it landed within ANCHOR_LAG_MS of the run.
 */
export function checkAgainstPublished(lines: AnchorLine[], published: PublishedAnchor[]) {
  const byRun = new Map(lines.map((l) => [l.run, l]));
  const conflicts = published.filter((p) => byRun.has(p.run) && byRun.get(p.run)!.head !== p.head);
  const anchored = (run: number) => {
    const l = byRun.get(run);
    if (!l) return false;
    return published.some((p) => p.run >= run && byRun.get(p.run)?.head === p.head && p.blockTime <= Date.parse(l.at) + ANCHOR_LAG_MS);
  };
  return { conflicts, anchored };
}
