/**
 * The website help chat's model call: Claude Haiku 5.5 through the official Anthropic SDK, with
 * its own key (VISITOR_CHAT_ANTHROPIC_API_KEY). It is the only model call in the API process, and
 * tests/adaptiveBrainBoundary.test.ts pins that: this file reaches no adaptive code, no Firestore
 * and nothing that sends messages, and nothing else in the API process reaches the SDK.
 *
 *  - Its own key name, so the adaptive worker's SDK (which goes through the cms relay) can never
 *    pick it up from the environment, and the chat can be switched off by removing one variable.
 *  - The SDK is loaded on the first chat, never at boot: an SDK that fails to load only breaks
 *    the chat, never the portal.
 *  - No retries (`maxRetries: 0`), a 30 s timeout, and the call is aborted when the visitor
 *    closes the panel.
 *  - Thinking off and effort low: the answers are short look-ups in the text it is given.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { CHAT_MODEL, MAX_OUTPUT_TOKENS, type ChatTurn } from './visitorChatCore';

export function chatModelConfigured(): boolean {
  return Boolean(process.env.VISITOR_CHAT_ANTHROPIC_API_KEY);
}

let client: Anthropic | null = null;

async function getClient(): Promise<Anthropic> {
  if (client) return client;
  const { default: AnthropicSdk } = await import('@anthropic-ai/sdk');
  client = new AnthropicSdk({
    apiKey: process.env.VISITOR_CHAT_ANTHROPIC_API_KEY,
    authToken: null,
    maxRetries: 0,
    timeout: 30_000,
    logLevel: 'warn',
  });
  return client;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Stream the answer, calling `onText` for each piece. Resolves with the usage when done. */
export async function streamChatAnswer(
  system: { fixed: string; live: string },
  messages: ChatTurn[],
  onText: (text: string) => void,
  signal: AbortSignal,
): Promise<{ usage: ChatUsage; stopReason: string | null }> {
  const anthropic = await getClient();
  const stream = anthropic.messages.stream(
    {
      model: CHAT_MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      system: [
        { type: 'text', text: system.fixed, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: system.live },
      ],
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    },
    { signal },
  );
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text);
  }
  const final = await stream.finalMessage();
  return {
    stopReason: final.stop_reason,
    usage: {
      inputTokens: final.usage.input_tokens,
      outputTokens: final.usage.output_tokens,
      cacheReadTokens: final.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: final.usage.cache_creation_input_tokens ?? 0,
    },
  };
}
