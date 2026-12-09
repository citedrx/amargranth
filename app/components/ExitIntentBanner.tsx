import {Suspense, useCallback, useEffect, useId, useRef, useState} from 'react';
import {Await, useLocation} from 'react-router';
import {useOptimisticCart} from '@shopify/hydrogen';
import type {CartApiQueryFragment} from 'storefrontapi.generated';
import exitBannerIllustration from '~/assets/exit-banner-illustration.png';
import {useAside} from '~/components/Aside';
import {
  exitBannerConfig,
  hasStartedCheckoutRecently,
} from '~/lib/exitBannerConfig';

/**
 * Exit-intent offer banner. Single content: the real, live NY2027 (10%
 * off, ends 15 Jan 2027 — confirmed via the Admin API) Shopify discount
 * code, shown for any enabled trigger — plain exit intent, an abandoned
 * cart, or an abandoned checkout (visitor started Shopify's hosted
 * checkout and came back without completing it). NY2027 replaced the
 * earlier DIWALI10 code (naturally expired, Diwali 2026 season) for the
 * New Year 2027 season.
 *
 * Real bug found and fixed when swapping DIWALI10 -> NY2027 (Dec 2026):
 * this component had NO expiry awareness at all — only the sticky
 * AnnouncementBar was date-gated off the real custom.sitewide_promo_end_date
 * Shop metafield. DIWALI10 expired 30 Nov 2026 but this popup kept showing
 * it for over a week with no code change, since exitBannerConfig.ts's
 * trigger flags have no concept of a real-world deadline. Fixed by gating
 * this component on the same `promoActive` boolean PageLayout.tsx already
 * computes server-side for the AnnouncementBar (root.tsx's promoActive,
 * from the same Shop metafield) — this popup now silently stops appearing
 * the moment the real promo end date passes, the same way the sticky bar
 * already did, with no manual follow-up needed next time a promo ends.
 * The discount CODE and bespoke seasonal copy below still need a manual
 * edit per season (deliberately kept bespoke, not metafield-driven, so the
 * festive flavor stays real copy rather than generic interpolation) — only
 * the "is this still live at all" gate is now automatic.
 *
 * Desktop uses the standard mouseleave-toward-top-of-viewport signal.
 * Mobile has no cursor, so it uses the two signals real exit-intent tools
 * (OptinMonster, Privy) actually ship for touch devices: a fast upward
 * scroll near the top of the page (the "reaching to leave" gesture) and,
 * as a fallback, a longer idle timer. Deliberately NOT using a
 * history.pushState/popstate back-button trap — that requires a second
 * back-press to actually leave, which is a real navigation anti-pattern
 * and a bad first impression for paid (Meta) traffic landing here.
 *
 * WHICH condition actually shows it (exit intent alone / abandoned cart /
 * abandoned checkout / any combination) is controlled entirely from
 * app/lib/exitBannerConfig.ts — nothing here needs to change to flip that.
 */

const STORAGE_KEY = 'ag_exit_banner_last_shown_at';
const DISCOUNT_CODE = 'NY2027';
const DISCOUNT_END_DATE_LABEL = '15 Jan 2027';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ARM_DELAY_MS = 8000;
const MIN_SCROLL_DEPTH_PX = 150;
const SCROLL_UP_VELOCITY_PX_PER_MS = 1.1;
const SCROLL_UP_MIN_DELTA_PX = 60;
const IDLE_FALLBACK_MS = 45000;
const EXCLUDED_PATH_PREFIXES = ['/cart', '/account'];

function hasShownRecently(): boolean {
  try {
    const last = window.localStorage.getItem(STORAGE_KEY);
    if (!last) return false;
    return Date.now() - Number(last) < ONE_DAY_MS;
  } catch {
    return false;
  }
}

function markShown() {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(Date.now()));
  } catch {
    // localStorage unavailable (private mode, blocked) — fall back to
    // showing once per page load only, handled by shownRef in the effect.
  }
}

export function ExitIntentBanner({
  cart,
  promoActive,
}: {
  cart: Promise<CartApiQueryFragment | null>;
  /** Same server-computed flag PageLayout.tsx passes to AnnouncementBar
   * (root.tsx's promoActive, off the real Shop promo end-date metafield) —
   * this popup never shows at all once the real promo has expired,
   * regardless of the trigger flags below. */
  promoActive: boolean;
}) {
  const {exitIntent, abandonedCart, abandonedCheckout} =
    exitBannerConfig.triggers;
  if (!promoActive) return null;
  if (!exitIntent && !abandonedCart && !abandonedCheckout) return null;

  return (
    <Suspense fallback={null}>
      <Await resolve={cart}>
        {(resolvedCart) => <ExitIntentBannerInner cart={resolvedCart} />}
      </Await>
    </Suspense>
  );
}

function ExitIntentBannerInner({
  cart,
}: {
  cart: CartApiQueryFragment | null;
}) {
  const optimisticCart = useOptimisticCart(cart);
  const cartQuantity = optimisticCart?.totalQuantity ?? 0;
  const location = useLocation();
  const {type: asideType} = useAside();
  const headingId = useId();
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const shownRef = useRef(false);
  const maxScrollRef = useRef(0);
  const cartQuantityRef = useRef(cartQuantity);
  cartQuantityRef.current = cartQuantity;

  const excluded = EXCLUDED_PATH_PREFIXES.some((prefix) =>
    location.pathname.startsWith(prefix),
  );

  const triggerBanner = useCallback(() => {
    if (shownRef.current || hasShownRecently()) return;
    const {exitIntent, abandonedCart, abandonedCheckout} =
      exitBannerConfig.triggers;
    const cartHasItems = cartQuantityRef.current > 0;
    const checkoutAbandoned =
      abandonedCheckout && cartHasItems && hasStartedCheckoutRecently();
    const eligible =
      checkoutAbandoned || (abandonedCart && cartHasItems) || exitIntent;
    if (!eligible) return;
    shownRef.current = true;
    markShown();
    setVisible(true);
  }, []);

  useEffect(() => {
    if (excluded || asideType !== 'closed' || hasShownRecently()) return;

    let armed = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastY = window.scrollY;
    let lastT = Date.now();
    maxScrollRef.current = window.scrollY;

    const armTimer = setTimeout(() => {
      armed = true;
    }, ARM_DELAY_MS);

    function resetIdleTimer() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (armed && maxScrollRef.current >= MIN_SCROLL_DEPTH_PX) {
          triggerBanner();
        }
      }, IDLE_FALLBACK_MS);
    }

    const isFinePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    function handleMouseOut(event: MouseEvent) {
      if (!armed) return;
      if (event.clientY > 0) return;
      if (event.relatedTarget) return; // moved to another in-page element
      triggerBanner();
    }

    function handleScroll() {
      const y = window.scrollY;
      maxScrollRef.current = Math.max(maxScrollRef.current, y);
      resetIdleTimer();

      if (armed && maxScrollRef.current >= MIN_SCROLL_DEPTH_PX) {
        const now = Date.now();
        const dt = now - lastT;
        if (dt > 80) {
          const dy = lastY - y; // positive = scrolled upward
          const velocity = dy / dt;
          if (
            dy > SCROLL_UP_MIN_DELTA_PX &&
            velocity > SCROLL_UP_VELOCITY_PX_PER_MS &&
            y < maxScrollRef.current - MIN_SCROLL_DEPTH_PX
          ) {
            triggerBanner();
          }
          lastY = y;
          lastT = now;
        }
      }
    }

    resetIdleTimer();
    window.addEventListener('scroll', handleScroll, {passive: true});
    window.addEventListener('touchstart', resetIdleTimer, {passive: true});
    if (isFinePointer) {
      document.addEventListener('mouseout', handleMouseOut);
    }

    return () => {
      clearTimeout(armTimer);
      if (idleTimer) clearTimeout(idleTimer);
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('touchstart', resetIdleTimer);
      document.removeEventListener('mouseout', handleMouseOut);
    };
  }, [excluded, asideType, triggerBanner, location.pathname]);

  useEffect(() => {
    if (!visible) return;
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    const controller = new AbortController();
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') setVisible(false);
      },
      {signal: controller.signal},
    );
    return () => {
      document.documentElement.style.overflow = previousOverflow;
      controller.abort();
    };
  }, [visible]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(DISCOUNT_CODE);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API unavailable/blocked (e.g. some in-app browsers) — the
      // code is still visible above to read or select manually.
    }
  }, []);

  if (!visible) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
    >
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 w-full h-full bg-ink/40 cursor-default"
        onClick={() => setVisible(false)}
      />
      <div className="relative w-full sm:max-w-[420px] border border-border shadow-xl rounded-t-card sm:rounded-card overflow-hidden">
        <img
          src={exitBannerIllustration}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 w-full h-full object-cover"
        />
        <div className="absolute inset-0 bg-base/55" />
        <button
          type="button"
          onClick={() => setVisible(false)}
          aria-label="Close"
          className="absolute top-3 right-3 w-11 h-11 flex items-center justify-center rounded-pill border border-border bg-base/80 text-ink-soft hover:border-accent hover:text-accent transition-colors text-xl leading-none"
        >
          &times;
        </button>
        <div className="relative p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
          <p className="text-micro font-semibold uppercase tracking-wide text-badge-sale mb-2">
            A New Year gift from us to you 🎉
          </p>
          <h3 id={headingId} className="text-ink mb-2">
            Get 10% off this New Year
          </h3>
          <p className="text-ink-soft text-body mb-4">
            Use code NY2027 at checkout — valid through {DISCOUNT_END_DATE_LABEL}
          </p>
          <div className="flex items-center justify-between gap-3 border-2 border-dashed border-border rounded-pill px-4 py-3 mb-4 bg-tint-sand">
            <span className="font-heading text-h2 font-bold lining-nums tracking-[0.06em] text-badge-sale">
              {DISCOUNT_CODE}
            </span>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="min-h-11 flex items-center text-small font-semibold text-accent hover:text-accent-hover transition-colors px-2 shrink-0"
            >
              {copied ? 'Copied!' : 'Copy code'}
            </button>
          </div>
          <a
            // A visitor with items already in their cart (abandoned cart /
            // abandoned checkout) lands back on /cart with the discount
            // already applied and the sticky Checkout button one tap away —
            // closer to a completed sale than sending them back to browse
            // the catalog. An empty cart (plain exit intent) still goes to
            // the catalog, since there's nothing to check out yet.
            href={`/discount/${DISCOUNT_CODE}?redirect=${cartQuantity > 0 ? '/cart' : '/collections/all'}`}
            onClick={() => setVisible(false)}
            className="block text-center w-full bg-accent hover:bg-accent-hover active:bg-accent-active text-white font-semibold text-body h-[52px] leading-[52px] rounded-pill no-underline hover:no-underline transition-colors"
          >
            Order now &amp; save
          </a>
        </div>
      </div>
    </div>
  );
}
