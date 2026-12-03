import { db } from '../firebase';
import { VISITOR_BASE_URL } from './shortlinks';
import { anySendRated, isReviewAskMessage, VenueAutomationChannel, VenueAutomationMessage } from './venueReviewAskRules';

/**
 * Decides, per login, whether a venue automation's review ask may go to this
 * guest. Rule and matching live in venueReviewAskRules.ts.
 *
 * The rating page (cms app/api/captive-public/venues/[id]/ratings) stores the
 * rating on the CaptivePortal_Marketing send whose link the guest used, so
 * "has rated" means any of this guest's sends carries a rating. wifiGuestId is
 * scoped to one access point, so this is per guest per access point.
 *
 * One equality filter: no composite index. The lookup runs at most once per
 * sender call, and only when a review ask is actually configured.
 */
export function reviewAskGate(venueId: string, wifiGuestId: string, logTag: string) {
  const rateUrl = `${VISITOR_BASE_URL}/${encodeURIComponent(venueId)}/rate`;
  let rated: Promise<boolean> | null = null;

  const hasRated = (): Promise<boolean> => {
    if (!rated) {
      rated = db
        .collection('CaptivePortal_Marketing')
        .where('wifiGuestId', '==', wifiGuestId)
        .select('rating', 'ratedAt')
        .get()
        .then((snap) => anySendRated(snap.docs.map((d) => d.data())))
        .catch((err) => {
          // Fail open: same as before this rule existed (the ask goes out).
          console.error('%s rating lookup failed, sending review ask anyway:', logTag, err);
          return false;
        });
    }
    return rated;
  };

  /** True when this message must be skipped for this guest. */
  return async function skipReviewAsk(msg: VenueAutomationMessage, channel: VenueAutomationChannel, index: number): Promise<boolean> {
    if (!isReviewAskMessage(msg, channel, rateUrl)) return false;
    if (!(await hasRated())) return false;
    console.log('%s Skipping review ask msg %d for wifi guest %s: already rated', logTag, index, wifiGuestId);
    return true;
  };
}
