import { logger } from '../../../../utils/logger.js';

/**
 * Side effects that run once an order reaches 'delivered', whoever marked it:
 * the rider, the restaurant (in-hotel / self orders), or an admin override.
 *
 * Every hook is idempotent per order and never throws, so calling this from more
 * than one place, or twice, is safe. The stale-trip auto-close sweep deliberately
 * does NOT call it (it skips settlement and leaves the order for manual review).
 */
export function runPostDeliveryHooks(orderId) {
    const id = String(orderId || '');
    if (!id) return;

    import('../../user/services/cashback.service.js')
        .then(({ awardOrderCashback }) => awardOrderCashback(id))
        .catch((e) => logger.warn(`cashback award hook failed: ${e?.message || e}`));

    import('../../user/services/referralCommission.service.js')
        .then(({ awardReferralOrderCommission }) => awardReferralOrderCommission(id))
        .catch((e) => logger.warn(`referral commission hook failed: ${e?.message || e}`));
}

/** Side effects when an order's payment is refunded (after or before delivery). */
export function runRefundHooks(orderId, reason = 'order_refunded') {
    const id = String(orderId || '');
    if (!id) return;
    import('../../user/services/referralCommission.service.js')
        .then(({ reverseReferralOrderCommission }) => reverseReferralOrderCommission(id, reason))
        .catch((e) => logger.warn(`referral reversal hook failed: ${e?.message || e}`));
}
