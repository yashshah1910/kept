/**
 * Where the agent's notices go. Every notice is appended to data/notices.log. If configured, it is also
 * posted to a Telegram chat (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID) and/or a Discord or Slack incoming
 * webhook (KEPT_WEBHOOK_URL). Tokens and webhook URLs are secrets: never logged.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../env.ts";

export interface Notice { title: string; body: string; level: "info" | "warn" | "alert" }

export function channels(): string[] {
  const c = ["notices.log"];
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) c.push("telegram");
  if (process.env.KEPT_WEBHOOK_URL) c.push("webhook");
  return c;
}

export function format(n: Notice, max = 1900): string {
  const icon = n.level === "alert" ? "🔴" : n.level === "warn" ? "🟠" : "🟢";
  const text = `${icon} ${n.title}\n\n${n.body}`.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Send to the log file and the configured chats. Returns the channels that failed ("telegram", "webhook"). `only` limits a retry to those. */
export async function notify(n: Notice, opts: { log?: boolean; only?: string[] } = {}): Promise<string[]> {
  const text = format(n);
  if (opts.log !== false) {
    mkdirSync(DATA_DIR, { recursive: true });
    appendFileSync(join(DATA_DIR, "notices.log"), `--- ${new Date().toISOString()} [${n.level}]\n${text}\n\n`);
  }
  const failures: string[] = [];
  const tg = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  const want = (c: string) => !opts.only || opts.only.includes(c);
  if (tg && chat && want("telegram")) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      });
      if (!r.ok) failures.push("telegram");
    } catch {
      failures.push("telegram");
    }
  }
  const hook = process.env.KEPT_WEBHOOK_URL;
  if (hook && want("webhook")) {
    try {
      // Discord reads `content`, Slack reads `text`; each ignores the other.
      const r = await fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: text, text }) });
      if (!r.ok) failures.push("webhook");
    } catch {
      failures.push("webhook");
    }
  }
  return failures;
}
