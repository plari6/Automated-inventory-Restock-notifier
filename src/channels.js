// Delivery channels. Every channel is { name, type, send(digest) }; one failing channel never blocks the others.
import crypto from 'node:crypto';
import { fetchJson } from './util.js';
import { renderSlack, renderMarkdown, renderTelegram, renderText, renderEmailHtml, renderJson, chunk } from './format.js';

export function createChannel(cfg, { fetchImpl = fetch, mailer } = {}) {
  const post = (url, body, headers) => fetchJson(url, { method: 'POST', body, headers, fetchImpl, retries: 2, timeoutMs: 15_000 });
  const base = { name: cfg.name, type: cfg.type };
  switch (cfg.type) {
    case 'slack':
      need(cfg, 'url');
      return { ...base, send: async (d) => { for (const t of chunk(renderSlack(d), 35_000)) await post(cfg.url, { text: t, unfurl_links: false }); } };
    case 'discord':
      need(cfg, 'url');
      // flags 4 = suppress link embeds, so the digest stays compact.
      return { ...base, send: async (d) => { for (const t of chunk(renderMarkdown(d), 1990)) await post(cfg.url, { content: t, flags: 4, allowed_mentions: { parse: [] } }); } };
    case 'teams':
      need(cfg, 'url');
      // Adaptive Card: accepted by Teams "Workflows" webhooks and the older incoming-webhook connector.
      return {
        ...base,
        send: async (d) => {
          for (const t of chunk(renderMarkdown(d), 20_000)) {
            await post(cfg.url, {
              type: 'message',
              attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: t.split('\n\n').map((p) => ({ type: 'TextBlock', text: p, wrap: true })) } }],
            });
          }
        },
      };
    case 'telegram': {
      need(cfg, 'botToken');
      need(cfg, 'chatId');
      const api = cfg.apiBase || 'https://api.telegram.org';
      return {
        ...base,
        send: async (d) => {
          for (const t of chunk(renderTelegram(d), 4000)) {
            await post(`${api}/bot${cfg.botToken}/sendMessage`, { chat_id: cfg.chatId, text: t, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(cfg.threadId ? { message_thread_id: Number(cfg.threadId) } : {}) });
          }
        },
      };
    }
    case 'webhook':
      need(cfg, 'url');
      return {
        ...base,
        send: async (d) => {
          const body = JSON.stringify(renderJson(d));
          const ts = Math.floor(Date.now() / 1000);
          const headers = { 'content-type': 'application/json', 'x-restock-timestamp': String(ts) };
          // Receiver checks: hex(HMAC-SHA256(secret, `${timestamp}.${body}`)) === x-restock-signature (after "sha256=").
          if (cfg.secret) headers['x-restock-signature'] = 'sha256=' + crypto.createHmac('sha256', cfg.secret).update(`${ts}.${body}`).digest('hex');
          await post(cfg.url, body, headers);
        },
      };
    case 'email': {
      need(cfg, 'to');
      const from = cfg.from || 'Restock Notifier <restock@localhost>';
      const to = String(cfg.to).split(',').map((s) => s.trim()).filter(Boolean);
      if (cfg.resendApiKey) {
        return { ...base, send: async (d) => post('https://api.resend.com/emails', { from, to, subject: d.title, html: renderEmailHtml(d), text: renderText(d) }, { authorization: `Bearer ${cfg.resendApiKey}` }) };
      }
      need(cfg, 'smtp');
      return {
        ...base,
        send: async (d) => {
          const transport = mailer || (await smtpTransport(cfg.smtp));
          await transport.sendMail({ from, to, subject: d.title, text: renderText(d), html: renderEmailHtml(d) });
        },
      };
    }
    case 'console':
      return { ...base, send: async (d) => console.log(`\n${renderText(d)}\n`) };
    default:
      throw new Error(`Channel "${cfg.name}": unknown type "${cfg.type}" (slack | teams | discord | telegram | email | webhook | console)`);
  }
}

function need(cfg, key) {
  if (!cfg[key]) throw new Error(`Channel "${cfg.name}" (${cfg.type}) is missing "${key}"`);
}

async function smtpTransport(smtp) {
  const { default: nodemailer } = await import('nodemailer');
  return nodemailer.createTransport({ host: smtp.host, port: smtp.port || 587, secure: Boolean(smtp.secure), auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined, connectionTimeout: 15_000 });
}

export function createChannels(configs, opts) {
  const ok = [];
  const errors = [];
  for (const c of configs) {
    try {
      ok.push(createChannel(c, opts));
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { channels: ok, errors };
}

/** Send one digest per channel name. Returns [{ channel, ok, error }]. */
export async function dispatch(byChannel, channels) {
  const results = [];
  await Promise.all(
    Object.entries(byChannel).map(async ([name, digest]) => {
      const ch = channels.find((c) => c.name === name);
      if (!ch) return results.push({ channel: name, ok: false, error: 'channel not configured' });
      try {
        await ch.send(digest);
        results.push({ channel: name, ok: true });
      } catch (e) {
        results.push({ channel: name, ok: false, error: e.message });
      }
    }),
  );
  return results;
}
