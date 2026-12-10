import twilio from 'twilio';
import { toSendableE164 } from './phone';

const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
const phoneNumber = process.env.TWILIO_PHONE_NUMBER;

/** Minimum delay (minutes) required for Twilio scheduled messages */
const TWILIO_MIN_SCHEDULE_MINUTES = 15;

/** Maximum delay (minutes) Twilio accepts: 35 days */
const TWILIO_MAX_SCHEDULE_MINUTES = 35 * 24 * 60;

/**
 * Combines phoneCountryCode and phone into E.164 format, or null when it can't.
 * Delegates to toSendableE164 in phone.ts: a typed "+" or "00" wins over the
 * country code, and one trunk "0" is dropped ("079 123 45 67" on +41 →
 * +41791234567). The old version glued the code onto whatever was typed.
 */
export function toE164(phoneCountryCode: string, phone: string): string | null {
  return toSendableE164(phoneCountryCode, phone);
}

/**
 * Schedules or sends an SMS via Twilio.
 * - If delayMinutes < 15 or env not configured: sends immediately
 * - If delayMinutes >= 15: uses Twilio schedule API
 * - MessagingServiceSid is required for scheduling; From number is used for immediate sends when MessagingServiceSid is absent
 * @returns Twilio message.sid on success, null when skipped (env missing)
 */
export async function scheduleSms(
  to: string,
  content: string,
  delayMinutes: number
): Promise<string | null> {
  if (!accountSid || !authToken) {
    console.warn('[TWILIO] Skipping SMS: TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN not set');
    return null;
  }

  const client = twilio(accountSid, authToken);

  const shouldSchedule =
    delayMinutes >= TWILIO_MIN_SCHEDULE_MINUTES &&
    delayMinutes <= TWILIO_MAX_SCHEDULE_MINUTES &&
    messagingServiceSid;

  const createParams: {
    to: string;
    body: string;
    scheduleType?: 'fixed';
    sendAt?: Date;
    messagingServiceSid?: string;
    from?: string;
    statusCallback?: string;
  } = {
    to,
    body: content,
  };

  // Tell Twilio where to POST delivery updates (queued/sent/delivered/failed/
  // undelivered). Without this, no status callback fires and every send is stuck
  // at "sent" in the portal. Built the same way twilioWebhook.ts validates the
  // signature URL so the two match exactly. A per-message statusCallback takes
  // precedence over the Messaging Service's console-configured callback.
  const publicUrl = process.env.SERVER_PUBLIC_URL;
  if (publicUrl) {
    createParams.statusCallback = `${publicUrl}/webhook/twilio/sms-status`;
  }

  if (shouldSchedule) {
    const sendAt = new Date(Date.now() + delayMinutes * 60 * 1000);
    createParams.scheduleType = 'fixed';
    createParams.sendAt = sendAt;
    createParams.messagingServiceSid = messagingServiceSid;
  } else {
    if (messagingServiceSid) {
      createParams.messagingServiceSid = messagingServiceSid;
    } else if (phoneNumber) {
      createParams.from = phoneNumber;
    } else {
      console.warn(
        '[TWILIO] Skipping SMS: TWILIO_MESSAGING_SERVICE_SID or TWILIO_PHONE_NUMBER required for sending'
      );
      return null;
    }
  }

  const message = await client.messages.create(createParams);
  return message.sid ?? null;
}
