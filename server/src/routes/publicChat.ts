/**
 * The website help chat. Mounted at `/public`, served from api.heidifi.ai.
 *
 *   POST /public/chat   { lang: 'en' | 'de', page: '/pricing', messages: [{ role, content }, …] }
 *     -> text/event-stream:  data: {"t":"…"}  (pieces of the answer)
 *                            data: {"done":true}  or  data: {"error":"…"}
 *                            data: {"contact":true}  (the bot wants the contact form shown)
 *     -> 400 / 429 / 503 JSON { error } before the stream starts.
 *   POST /public/chat/contact { lang, page, name, email?, phone?, venue?, note?, transcript }
 *     -> 200 { ok } after one email to the team (CHAT_CONTACT_TO, default contact@heidifi.ai)
 *     -> 400 { error: field } / 429 / 503 / 502.
 *   GET /public/chat/status -> { available, contact }  (the site hides the bubble when false)
 *
 * Kill switch: VISITOR_CHAT_ENABLED=off turns the chat and the contact form off at once (the
 * status says unavailable, so the bubble disappears within a minute).
 *
 * The rules (sizes, prompt, limits) are in chat/visitorChatCore.ts; the model call is in
 * chat/visitorChatModel.ts. This file is the transport: CORS, limits, the grounding data, SSE.
 *
 * Privacy: the visitor's text goes to Anthropic for the answer and is not stored here. Contact
 * details go only into the email to the team. The log lines hold counts and token usage only.
 */

import { Router, Request, Response } from 'express';
import { buildPublicPricing } from './publicPricing';
import type { PublicPricing } from '../services/publicPricing';
import {
  buildContactEmail,
  buildSystem,
  chatClientKey,
  chatSwitchedOn,
  DailyCap,
  looksLikeInjection,
  MarkerFilter,
  MAX_CHAT_TOKENS,
  parseChatRequest,
  parseContactRequest,
  TokenBudget,
  WindowLimiter,
  type ChatKnowledge,
} from '../chat/visitorChatCore';
import { chatModelConfigured, streamChatAnswer } from '../chat/visitorChatModel';
import { emailConfigured, sendTeamEmail } from '../services/brevo';

const router = Router();

const ALLOWED_ORIGINS = (
  process.env.PUBLIC_CHAT_ORIGINS || process.env.PUBLIC_PRICING_ORIGINS || 'https://heidifi.ai,https://www.heidifi.ai'
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/** Where the site text comes from: the landing site's own feed, so the bot follows the site. */
const KNOWLEDGE_URL = process.env.CHAT_KNOWLEDGE_URL || 'https://www.heidifi.ai/api/chat-knowledge';

const CONTACT_TO = process.env.CHAT_CONTACT_TO || 'contact@heidifi.ai';
const DAY_MS = 24 * 60 * 60_000;

const perIpHour = new WindowLimiter(Number(process.env.CHAT_PER_IP_HOUR) || 20, 60 * 60_000);
const perIpMinute = new WindowLimiter(5, 60_000);
const daily = new DailyCap(Number(process.env.CHAT_DAILY_CAP) || 2000);
const perChat = new TokenBudget(Number(process.env.CHAT_MAX_TOKENS) || MAX_CHAT_TOKENS);

// Contact emails: a few per visitor and per address a day, and a cap for the whole site, so the
// form can't be used to flood the team's inbox.
const contactPerIp = new WindowLimiter(Number(process.env.CHAT_CONTACT_PER_IP_DAY) || 3, DAY_MS);
const contactPerAddress = new WindowLimiter(2, DAY_MS);
const contactDaily = new DailyCap(Number(process.env.CHAT_CONTACT_DAILY_CAP) || 50);

/** The kill switch, read on every request so a restart with the new value is all it takes. */
const switchedOn = () => chatSwitchedOn(process.env.VISITOR_CHAT_ENABLED);

const TTL_MS = 10 * 60_000;
let knowledge: { value: ChatKnowledge; at: number } | null = null;
let pricing: { value: PublicPricing; at: number } | null = null;

async function loadKnowledge(): Promise<ChatKnowledge | null> {
  if (knowledge && Date.now() - knowledge.at < TTL_MS) return knowledge.value;
  try {
    const res = await fetch(KNOWLEDGE_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as ChatKnowledge;
    if (typeof body?.site !== 'string' || !Array.isArray(body.guides)) throw new Error('bad shape');
    knowledge = { value: body, at: Date.now() };
  } catch (err) {
    console.error('[public-chat] knowledge feed failed:', (err as Error).message);
  }
  // A stale copy beats none.
  return knowledge?.value ?? null;
}

async function loadPricing(): Promise<PublicPricing | null> {
  if (pricing && Date.now() - pricing.at < TTL_MS) return pricing.value;
  try {
    pricing = { value: await buildPublicPricing(), at: Date.now() };
  } catch (err) {
    console.error('[public-chat] pricing failed:', (err as Error).message);
  }
  return pricing?.value ?? null;
}

function applyCors(req: Request, res: Response, methods = 'POST, OPTIONS'): void {
  const origin = req.header('origin');
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

/**
 * GET /public/chat/status -> { available }. The site shows the chat bubble only when this says
 * true, so a server without the key (or one not yet deployed) shows no broken chat.
 */
router.get('/chat/status', (req: Request, res: Response) => {
  applyCors(req, res, 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=60');
  const on = switchedOn();
  res.json({ available: on && chatModelConfigured(), contact: on && emailConfigured() });
});

router.options(['/chat', '/chat/contact'], (req: Request, res: Response) => {
  applyCors(req, res);
  res.status(204).end();
});

router.post('/chat', async (req: Request, res: Response) => {
  applyCors(req, res);
  res.setHeader('Cache-Control', 'no-store');

  const origin = req.header('origin');
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
    res.status(403).json({ error: 'origin' });
    return;
  }
  if (!switchedOn() || !chatModelConfigured()) {
    res.status(503).json({ error: 'unavailable' });
    return;
  }
  const parsed = parseChatRequest(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error === 'chat_too_long' ? 'chat_limit' : parsed.error });
    return;
  }
  if (!perChat.allows(parsed.conversationId)) {
    res.status(429).json({ error: 'chat_limit' });
    return;
  }
  const key = chatClientKey(req.get('x-forwarded-for'), req.ip);
  if (!perIpMinute.take(key) || !perIpHour.take(key)) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  if (!daily.take()) {
    res.status(429).json({ error: 'busy' });
    return;
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

  // An obvious attempt to take over the bot gets the refusal without a model call.
  if (looksLikeInjection(parsed.messages[parsed.messages.length - 1].content)) {
    res.flushHeaders();
    send({ error: 'refusal' });
    send({ done: true });
    res.end();
    console.log(`[public-chat] refused lang=${parsed.lang} reason=injection`);
    return;
  }

  const [kb, prices] = await Promise.all([loadKnowledge(), loadPricing()]);
  const system = buildSystem(kb, prices, parsed);
  res.flushHeaders();

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const started = Date.now();
  try {
    const marker = new MarkerFilter();
    const { usage, stopReason } = await streamChatAnswer(
      system,
      parsed.messages,
      (t) => {
        const out = marker.push(t);
        if (out) send({ t: out });
      },
      abort.signal,
    );
    const rest = marker.flush();
    if (rest) send({ t: rest });
    perChat.add(parsed.conversationId, usage.inputTokens + usage.outputTokens);
    if (stopReason === 'refusal') send({ error: 'refusal' });
    if (marker.found) send({ contact: true });
    send({ done: true });
    console.log(
      `[public-chat] ok lang=${parsed.lang} turns=${parsed.messages.length} ms=${Date.now() - started} in=${usage.inputTokens} cache_read=${usage.cacheReadTokens} cache_write=${usage.cacheWriteTokens} out=${usage.outputTokens} stop=${stopReason} contact=${marker.found}`,
    );
  } catch (err) {
    if (!abort.signal.aborted) {
      const e = err as { status?: number; name?: string };
      console.error(`[public-chat] model failed: ${e.name ?? 'Error'} status=${e.status ?? '-'}`);
      send({ error: 'failed' });
    }
  } finally {
    res.end();
  }
});

/**
 * POST /public/chat/contact: the visitor's name and email or phone, sent to the team by email
 * with the chat so far. Reply-to is the visitor, so the team answers them directly. Nothing is
 * stored here.
 */
router.post('/chat/contact', async (req: Request, res: Response) => {
  applyCors(req, res);
  res.setHeader('Cache-Control', 'no-store');

  const origin = req.header('origin');
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
    res.status(403).json({ error: 'origin' });
    return;
  }
  if (!switchedOn() || !emailConfigured()) {
    res.status(503).json({ error: 'unavailable' });
    return;
  }
  const parsed = parseContactRequest(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const key = chatClientKey(req.get('x-forwarded-for'), req.ip);
  if (!contactPerIp.take(key)) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  // A bot filled the hidden field: answer as if it worked, send nothing.
  if (parsed.bot) {
    console.log('[public-chat] contact dropped reason=honeypot');
    res.json({ ok: true });
    return;
  }
  if (!contactPerAddress.take(parsed.email || parsed.phone.replace(/\D/g, ''))) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  if (!contactDaily.take()) {
    res.status(429).json({ error: 'busy' });
    return;
  }

  const { subject, html } = buildContactEmail(parsed);
  try {
    await sendTeamEmail({
      to: CONTACT_TO,
      subject,
      html,
      ...(parsed.email ? { replyTo: { email: parsed.email, name: parsed.name } } : {}),
    });
    console.log(
      `[public-chat] contact sent lang=${parsed.lang} email=${Boolean(parsed.email)} phone=${Boolean(parsed.phone)} turns=${parsed.transcript.length}`,
    );
    res.json({ ok: true });
  } catch (err) {
    const e = err as { statusCode?: number; name?: string };
    console.error(`[public-chat] contact email failed: ${e.name ?? 'Error'} status=${e.statusCode ?? '-'}`);
    res.status(502).json({ error: 'failed' });
  }
});

export default router;
