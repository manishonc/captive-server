/**
 * The website help chat. Mounted at `/public`, served from api.heidifi.ai.
 *
 *   POST /public/chat   { lang: 'en' | 'de', page: '/pricing', messages: [{ role, content }, …] }
 *     -> text/event-stream:  data: {"t":"…"}  (pieces of the answer)
 *                            data: {"done":true}  or  data: {"error":"…"}
 *     -> 400 / 429 / 503 JSON { error } before the stream starts.
 *   GET /public/chat/status -> { available: boolean }  (the site hides the bubble when false)
 *
 * The rules (sizes, prompt, limits) are in chat/visitorChatCore.ts; the model call is in
 * chat/visitorChatModel.ts. This file is the transport: CORS, limits, the grounding data, SSE.
 *
 * Privacy: the visitor's text goes to Anthropic for the answer and is not stored here. The log
 * line holds counts and token usage only.
 */

import { Router, Request, Response } from 'express';
import { buildPublicPricing } from './publicPricing';
import type { PublicPricing } from '../services/publicPricing';
import {
  buildSystem,
  chatClientKey,
  DailyCap,
  parseChatRequest,
  WindowLimiter,
  type ChatKnowledge,
} from '../chat/visitorChatCore';
import { chatModelConfigured, streamChatAnswer } from '../chat/visitorChatModel';

const router = Router();

const ALLOWED_ORIGINS = (
  process.env.PUBLIC_CHAT_ORIGINS || process.env.PUBLIC_PRICING_ORIGINS || 'https://heidifi.ai,https://www.heidifi.ai'
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/** Where the site text comes from: the landing site's own feed, so the bot follows the site. */
const KNOWLEDGE_URL = process.env.CHAT_KNOWLEDGE_URL || 'https://www.heidifi.ai/api/chat-knowledge';

const perIpHour = new WindowLimiter(Number(process.env.CHAT_PER_IP_HOUR) || 20, 60 * 60_000);
const perIpMinute = new WindowLimiter(5, 60_000);
const daily = new DailyCap(Number(process.env.CHAT_DAILY_CAP) || 2000);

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
  res.json({ available: chatModelConfigured() });
});

router.options('/chat', (req: Request, res: Response) => {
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
  if (!chatModelConfigured()) {
    res.status(503).json({ error: 'unavailable' });
    return;
  }
  const parsed = parseChatRequest(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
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

  const [kb, prices] = await Promise.all([loadKnowledge(), loadPricing()]);
  const system = buildSystem(kb, prices, parsed);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const started = Date.now();
  try {
    const { usage, stopReason } = await streamChatAnswer(system, parsed.messages, (t) => send({ t }), abort.signal);
    if (stopReason === 'refusal') send({ error: 'refusal' });
    send({ done: true });
    console.log(
      `[public-chat] ok lang=${parsed.lang} turns=${parsed.messages.length} ms=${Date.now() - started} in=${usage.inputTokens} cache_read=${usage.cacheReadTokens} cache_write=${usage.cacheWriteTokens} out=${usage.outputTokens} stop=${stopReason}`,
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

export default router;
