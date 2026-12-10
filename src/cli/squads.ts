/**
 * npm run squads -- setup                 create the devnet multisig, test USDC and vault
 * npm run squads -- info                  addresses and balances
 * npm run squads -- status <index>        proposal status
 * npm run squads -- approve <index> a|b   a human approver votes
 * npm run squads -- approve <index> agent shows the agent's vote is refused on chain
 * npm run squads -- execute <index>       run the approved payment
 */
import "../env.ts";
import { approve, balances, execute, explorer, keys, loadState, proposalStatus, setup, type Signer } from "../settle/squads.ts";

const [cmd, a1, a2] = process.argv.slice(2);
const need = () => {
  const s = loadState();
  if (!s) { console.error("No multisig yet. Run: npm run squads -- setup"); process.exit(2); }
  return s;
};
const micro = (x: bigint) => (Number(x) / 1e6).toFixed(6);

try {
  switch (cmd) {
    case "setup": {
      const s = await setup();
      console.log(JSON.stringify(s, null, 2));
      // Public addresses only. Pasting them into the mandate pins the contract to this multisig, and
      // `verify --chain` then refuses any state file that names a different one.
      console.log(`\nPaste into the mandate's squads: block to pin it to this multisig:\n  multisig: "${s.multisig}"\n  vault_index: ${s.vaultIndex}\n  payee: "${s.payee}"\n  usdc_mint: "${s.usdcMint}"\n  agent: "${s.members.find((x) => /agent/i.test(x.role))?.pubkey ?? ""}"`);
      break;
    }
    case "info": {
      const s = need();
      const b = await balances(s);
      console.log(`multisig ${s.multisig}  ${explorer("address", s.multisig)}`);
      console.log(`vault    ${s.vault}  holds ${micro(b.vault)} ${s.usdcLabel}`);
      console.log(`payee    ${s.payee}  holds ${micro(b.payee)}`);
      for (const mbr of s.members) console.log(`member   ${mbr.role.padEnd(20)} ${mbr.pubkey}  [${mbr.permissions.join(", ")}]`);
      break;
    }
    case "status": {
      const s = need();
      console.log(await proposalStatus(s, BigInt(a1)));
      break;
    }
    case "approve": {
      const s = need();
      const who = (a2 ?? "a") as Signer;
      try {
        const sig = await approve(s, BigInt(a1), who);
        console.log(`approved by ${who}: ${explorer("tx", sig)}`);
      } catch (e) {
        if (who === "agent") console.log(`As designed, the chain refused the agent's vote: ${(e as Error).message.split("\n")[0].slice(0, 200)}`);
        else throw e;
      }
      console.log(await proposalStatus(s, BigInt(a1)));
      break;
    }
    case "execute": {
      const s = need();
      const sig = await execute(s, BigInt(a1));
      const b = await balances(s);
      console.log(`executed: ${explorer("tx", sig)}\nvault now ${micro(b.vault)}, payee now ${micro(b.payee)}`);
      break;
    }
    case "keys": {
      const k = keys();
      for (const [n, kp] of Object.entries(k)) console.log(`${n.padEnd(10)} ${kp.publicKey.toBase58()}`);
      break;
    }
    default:
      console.log("usage: npm run squads -- setup | info | keys | status <i> | approve <i> a|b|agent | execute <i>");
  }
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
