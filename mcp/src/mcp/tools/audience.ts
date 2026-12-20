/**
 * Audience preview tool — who a campaign segment would reach, per channel.
 * Mirrors the CMS audience-preview route: venues → access points → guests,
 * then channel-aware consent filtering (email unsubscribe vs SMS STOP vs
 * WhatsApp opt-out are independent suppressions).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  NO_TENANT,
  addTool,
  errorResult,
  getGuestsForApIds,
  getTenantAccessPoints,
  jsonResult,
  tenantFrom,
} from '../shared';
import {
  UNKNOWN_COUNTRY,
  guestCallingCode,
  matchesCountryFilter,
  normalizeCallingCode,
  type CountryFilter,
} from '../../guestCountry';

type Raw = Record<string, unknown>;

/** Base marketing consent (mirrors server/src/services/campaigns.ts isOptedIn). */
function hasMarketingConsent(u: Raw): boolean {
  if (u.status === 'archived') return false;
  const consent = u.marketingConsent as Raw | undefined;
  if (consent && consent.given === false) return false;
  return u.marketingOptIn === true || (consent ? consent.given === true : false);
}

/** Channel-aware opt-in: email unsubscribe ≠ SMS STOP ≠ WhatsApp opt-out. */
export function isOptedInFor(u: Raw, channel: 'email' | 'sms' | 'whatsapp'): boolean {
  if (!hasMarketingConsent(u)) return false;
  if (channel === 'email' && u.unsubscribed === true) return false;
  if (channel === 'sms' && u.smsOptOut === true) return false;
  if (channel === 'whatsapp' && u.whatsappOptOut === true) return false;
  return true;
}

function guestDate(u: Raw): number | null {
  const created = u.createdAt as { toDate?: () => Date } | string | undefined;
  if (!created) return null;
  if (typeof created === 'string') {
    const t = new Date(created).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return created.toDate?.()?.getTime() ?? null;
}

/**
 * The guest's splash language, or 'unknown'.
 *
 * Unknown covers both "captured before the venue offered a choice" and a code
 * we no longer support — either way the guest is unreachable by a
 * language-targeted send, which is what the bucket has to mean.
 */
function guestLanguage(data: Record<string, unknown>): string {
  const raw = data.language;
  if (typeof raw !== 'string') return 'unknown';
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  return ['en', 'de', 'it', 'fr'].includes(base) ? base : 'unknown';
}

/** The channels a guest can be reached on: an address or number, and no opt-out there. */
function reachableOn(data: Raw): { email: boolean; sms: boolean; whatsapp: boolean } {
  const email = typeof data.email === 'string' && data.email.includes('@');
  const phone = typeof data.phone === 'string' && String(data.phone).replace(/\D/g, '').length >= 8;
  return {
    email: email && isOptedInFor(data, 'email'),
    sms: phone && isOptedInFor(data, 'sms'),
    whatsapp: phone && isOptedInFor(data, 'whatsapp'),
  };
}

export function registerAudienceTools(server: McpServer): void {
  addTool<{
    venueIds?: string[];
    signedUpAfter?: string;
    signedUpBefore?: string;
    language?: string;
    country?: CountryFilter;
  }>(
    server,
    'preview_audience',
    'Preview how many opted-in guests a campaign segment reaches, broken down per channel (email needs an address + no unsubscribe; SMS a phone + no STOP; WhatsApp a phone + no opt-out), per guest language and per country. byCountry counts the reachable guests per phone calling code before any country filter ("unknown" = no phone number on file, left out whenever a country filter is set). Always show these numbers to the user before sending.',
    {
      venueIds: z.array(z.string()).optional().describe('Restrict to these venues; empty/omitted = all venues.'),
      signedUpAfter: z.string().optional().describe('ISO date — only guests who signed up after this.'),
      signedUpBefore: z.string().optional().describe('ISO date — only guests who signed up before this.'),
      language: z
        .enum(['en', 'de', 'it', 'fr', 'unknown'])
        .optional()
        .describe(
          'Count only guests who chose this language on the splash screen. "unknown" = captured '
          + 'before the venue offered a choice. Omit to count everyone — byLanguage is returned '
          + 'either way, so you can see the spread before deciding to target.',
        ),
      country: z
        .object({
          mode: z.enum(['include', 'exclude']),
          callingCodes: z.array(z.string()),
        })
        .optional()
        .describe(
          'Count only guests from these countries ("include") or everyone except them ("exclude"), '
          + 'by the calling code of their phone number without the "+": "41" Switzerland, '
          + '"91" India, "1" US/Canada. Guests with no phone number are left out while this is set. '
          + 'Omit to count everyone; byCountry is returned either way.',
        ),
    },
    async (args, extra) => {
      const tenantUserId = tenantFrom(extra);
      if (!tenantUserId) return errorResult(NO_TENANT);

      const accessPoints = await getTenantAccessPoints(tenantUserId);
      const venueFilter = (args.venueIds ?? []).filter(Boolean);
      const apIds = accessPoints
        .filter((ap) => venueFilter.length === 0 || venueFilter.includes(ap.venueId))
        .map((ap) => ap.id);

      if (apIds.length === 0) {
        return jsonResult({ total: 0, perChannel: { email: 0, sms: 0, whatsapp: 0 }, note: 'No access points match this segment.' });
      }

      const after = args.signedUpAfter ? new Date(args.signedUpAfter).getTime() : null;
      const before = args.signedUpBefore ? new Date(args.signedUpBefore).getTime() : null;

      const wantLanguage = args.language ?? null;

      // Unknown codes are refused, as the campaign validator refuses them, so
      // the numbers shown are the numbers the saved campaign would get.
      let wantCountry: CountryFilter | null = null;
      if (args.country) {
        const callingCodes: string[] = [];
        for (const entry of args.country.callingCodes) {
          const code = normalizeCallingCode(entry);
          if (!code) return errorResult(`Unknown calling code "${entry}". Use codes like "41", "91" or "1".`);
          if (!callingCodes.includes(code)) callingCodes.push(code);
        }
        if (callingCodes.length > 0) wantCountry = { mode: args.country.mode, callingCodes };
      }

      const pool = (await getGuestsForApIds(apIds)).filter(({ data }) => {
        const t = guestDate(data);
        if (after !== null && (t === null || t < after)) return false;
        if (before !== null && (t === null || t > before)) return false;
        if (wantLanguage && guestLanguage(data) !== wantLanguage) return false;
        return true;
      });

      // Counted before the country filter, over guests reachable on some
      // channel: what each country would add to this audience.
      const byCountry: Record<string, number> = {};
      const guests = pool.filter(({ data }) => {
        const code = guestCallingCode(data);
        const reach = reachableOn(data);
        if (reach.email || reach.sms || reach.whatsapp) {
          const key = code ?? UNKNOWN_COUNTRY;
          byCountry[key] = (byCountry[key] ?? 0) + 1;
        }
        return matchesCountryFilter(code, wantCountry);
      });

      let total = 0;
      const perChannel = { email: 0, sms: 0, whatsapp: 0 };
      // Always computed: deciding whether language targeting is worth setting up
      // needs the spread, not just the filtered total.
      const byLanguage: Record<string, number> = {};
      for (const { data } of guests) {
        byLanguage[guestLanguage(data)] = (byLanguage[guestLanguage(data)] ?? 0) + 1;
        const reach = reachableOn(data);
        if (reach.email || reach.sms || reach.whatsapp) total += 1;
        if (reach.email) perChannel.email += 1;
        if (reach.sms) perChannel.sms += 1;
        if (reach.whatsapp) perChannel.whatsapp += 1;
      }

      return jsonResult({ total, perChannel, byLanguage, byCountry });
    },
  );
}
