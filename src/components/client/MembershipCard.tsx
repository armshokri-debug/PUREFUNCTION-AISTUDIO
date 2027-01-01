import React from 'react';
import { nativePlatform } from '../../lib/native';

/** Mindbody checkout for "Remote Coaching (Month-to-Month)". Payment happens on Mindbody, never in the app. */
export const REMOTE_COACHING_URL =
  'https://go.mindbodyonline.com/book/app/pricing/bus_1166RQ84zx6x8XhnM9/cntr_1166RQ84zx6x8UFkUv';

/** The studio's Mindbody client account page (sign-in, purchases, memberships). */
export const MINDBODY_ACCOUNT_URL = 'https://go.mindbodyonline.com/book/account/673062';

/**
 * Shown to clients only. Hidden in the Android app until Google Play's rules for
 * outside payment links have been checked. This card does not unlock anything:
 * coaches confirm membership in Mindbody.
 */
export const MembershipCard: React.FC = () => {
  if (nativePlatform() === 'android') return null;
  return (
    <section aria-label="Remote coaching membership" className="pf-surface bg-white text-[#111827] rounded-2xl p-4">
      <h2 className="text-sm font-bold">Remote coaching membership</h2>
      <p className="text-sm text-gray-600 mt-1">
        $85 per month, renews monthly until you cancel. Already a member, or training with us in person? Nothing to do here.
      </p>
      <a
        href={REMOTE_COACHING_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-3 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#111827] px-4 text-sm font-semibold text-white"
      >
        Subscribe on Mindbody
      </a>
      <a
        href={MINDBODY_ACCOUNT_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-1 ml-1 inline-flex min-h-[44px] items-center px-2 text-sm font-medium text-gray-600 underline underline-offset-4"
      >
        Manage or cancel
      </a>
      <p className="text-xs text-gray-600 mt-1">
        Cancel anytime; you keep access to the end of the month you paid for. In the Mindbody app: Settings (gear) &gt;
        Manage or cancel contracts. Need help? Call <a className="underline" href="tel:+18188509180">(818) 850-9180</a>.
      </p>
    </section>
  );
};
