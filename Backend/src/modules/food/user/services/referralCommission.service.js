import mongoose from 'mongoose';
import { FoodUserWallet } from '../models/userWallet.model.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodTransaction } from '../../orders/models/foodTransaction.model.js';
import { FoodReferralSettings } from '../../admin/models/referralSettings.model.js';
import { FoodReferralEarning } from '../../admin/models/referralEarning.model.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DAY_MS = 24 * 60 * 60 * 1000;

async function getSettings() {
    return FoodReferralSettings.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
}

/** Base the percentage applies to: items after discount, before tax and fees. */
function commissionBase(order) {
    const subtotal = Number(order?.pricing?.subtotal) || 0;
    const discount = Number(order?.pricing?.discount) || 0;
    return Math.max(0, round2(subtotal - discount));
}

async function recordSkip(order, referrerId, reason, extra = {}) {
    try {
        await FoodReferralEarning.create({
            orderId: order._id,
            orderDisplayId: order.order_id || '',
            referrerId,
            refereeId: order.userId,
            restaurantId: order.restaurantId || null,
            baseAmount: commissionBase(order),
            percent: Number(extra.percent) || 0,
            amount: 0,
            status: 'skipped',
            skipReason: reason
        });
    } catch {
        /* duplicate = already decided for this order */
    }
    return { awarded: false, reason };
}

/**
 * Pay the referrer their percentage of a delivered order placed by someone they referred.
 *
 * Idempotent per order (unique orderId on FoodReferralEarning). Never throws: a
 * failure here must not affect the delivery.
 */
export async function awardReferralOrderCommission(orderId) {
    try {
        if (!mongoose.Types.ObjectId.isValid(String(orderId))) return { awarded: false, reason: 'invalid_order' };
        const order = await FoodOrder.findById(orderId)
            .select('_id order_id userId restaurantId pricing orderStatus orderType')
            .lean();
        if (!order) return { awarded: false, reason: 'order_not_found' };
        if (order.orderStatus !== 'delivered') return { awarded: false, reason: 'not_delivered' };

        const settings = await getSettings();
        if (!settings?.orderCommissionEnabled) return { awarded: false, reason: 'disabled' };

        const customer = await FoodUser.findById(order.userId).select('referredBy createdAt phone').lean();
        if (!customer?.referredBy) return { awarded: false, reason: 'not_referred' };

        const already = await FoodReferralEarning.findOne({ orderId: order._id }).select('_id').lean();
        if (already) return { awarded: false, reason: 'already_decided' };

        const referrerId = customer.referredBy;
        const firstPercent = Number(settings.orderCommissionPercent) || 0;
        // Legacy settings docs have no repeat percent: keep paying the single rate.
        const repeatPercent = Number(settings.orderCommissionRepeatPercent ?? settings.orderCommissionPercent) || 0;
        let percent = firstPercent;

        // Orders a merchant placed for a hotel guest are not the referred customer's own orders.
        if (order.orderType === 'MERCHANT_SELF') return recordSkip(order, referrerId, 'merchant_self_order', { percent });
        if (String(referrerId) === String(order.userId)) return recordSkip(order, referrerId, 'self_referral', { percent });

        const referrer = await FoodUser.findById(referrerId).select('_id phone isActive isDeleted').lean();
        if (!referrer || referrer.isDeleted === true || referrer.isActive === false) {
            return recordSkip(order, referrerId, 'referrer_inactive', { percent });
        }
        if (referrer.phone && customer.phone && String(referrer.phone) === String(customer.phone)) {
            return recordSkip(order, referrerId, 'same_phone', { percent });
        }

        const base = commissionBase(order);
        if (base < (Number(settings.orderCommissionMinOrderValue) || 0)) {
            return recordSkip(order, referrerId, 'below_min_order', { percent });
        }

        const validityDays = Number(settings.orderCommissionValidityDays) || 0;
        if (validityDays > 0 && customer.createdAt) {
            const expiresAt = new Date(customer.createdAt).getTime() + validityDays * DAY_MS;
            if (Date.now() > expiresAt) return recordSkip(order, referrerId, 'validity_expired', { percent });
        }

        const prior = await FoodReferralEarning.find({
            referrerId,
            refereeId: order.userId,
            status: 'credited'
        })
            .select('amount')
            .lean();

        const maxOrders = Number(settings.orderCommissionMaxOrders) || 0;
        if (maxOrders > 0 && prior.length >= maxOrders) {
            return recordSkip(order, referrerId, 'max_orders_reached', { percent });
        }

        // 5% on the referred customer's first earning order, 1% on every one after (admin-configurable).
        if (prior.length > 0) percent = repeatPercent;

        let amount = round2((base * percent) / 100);
        const perOrderCap = Number(settings.orderCommissionMaxPerOrder) || 0;
        if (perOrderCap > 0) amount = Math.min(amount, perOrderCap);
        const perRefereeCap = Number(settings.orderCommissionMaxPerReferee) || 0;
        if (perRefereeCap > 0) {
            const earned = prior.reduce((s, e) => s + (Number(e.amount) || 0), 0);
            amount = Math.min(amount, Math.max(0, round2(perRefereeCap - earned)));
        }
        amount = round2(amount);
        if (amount <= 0) return recordSkip(order, referrerId, 'cap_reached', { percent });

        const fundedBy = settings.orderCommissionFundedBy === 'restaurant' ? 'restaurant' : 'platform';

        // Claim the order first; the unique index makes a concurrent retry fail here.
        try {
            await FoodReferralEarning.create({
                orderId: order._id,
                orderDisplayId: order.order_id || '',
                referrerId,
                refereeId: order.userId,
                restaurantId: order.restaurantId || null,
                baseAmount: base,
                percent,
                fundedBy,
                amount,
                status: 'credited'
            });
        } catch (e) {
            if (e?.code === 11000) return { awarded: false, reason: 'already_decided' };
            throw e;
        }

        const oid = new mongoose.Types.ObjectId(String(referrerId));
        await FoodUserWallet.updateOne(
            { userId: oid },
            {
                $setOnInsert: { userId: oid },
                $inc: { balance: amount, referralEarnings: amount },
                $push: {
                    transactions: {
                        $each: [
                            {
                                type: 'addition',
                                amount,
                                status: 'Completed',
                                createdAt: new Date(),
                                updatedAt: new Date(),
                                description: `Referral earning (${percent}%) on your friend's order ${order.order_id || ''}`.trim(),
                                metadata: {
                                    source: 'referral_order_commission',
                                    orderId: String(order._id),
                                    orderDisplayId: order.order_id || String(order._id),
                                    refereeId: String(order.userId)
                                }
                            }
                        ],
                        $position: 0
                    }
                }
            },
            { upsert: true }
        );

        // Ledger: who funded it. Restaurant-funded comes off the restaurant's share.
        const txUpdate =
            fundedBy === 'restaurant'
                ? { $inc: { 'amounts.restaurantShare': -amount, 'amounts.referralCommission': amount } }
                : { $inc: { 'amounts.platformNetProfit': -amount, 'amounts.referralCommission': amount } };
        await FoodTransaction.updateOne(
            { orderId: order._id },
            { ...txUpdate, $set: { 'amounts.referralCommissionFundedBy': fundedBy } }
        ).catch((e) => logger.warn(`referral commission ledger update failed: ${e?.message || e}`));

        try {
            const { notifyOwnerSafely } = await import('../../orders/services/order.helpers.js');
            void notifyOwnerSafely(
                { ownerType: 'USER', ownerId: String(referrerId) },
                {
                    title: 'You earned a referral reward! 🎉',
                    body: `₹${amount} added to your wallet from your friend's order.`,
                    data: { type: 'referral_order_commission', amount: String(amount), orderId: String(order._id) }
                }
            );
        } catch {
            /* notification failure must not affect the credit */
        }

        logger.info(`Referral commission ₹${amount} credited to ${referrerId} for order ${order._id}`);
        return { awarded: true, amount };
    } catch (e) {
        logger.warn(`awardReferralOrderCommission failed: ${e?.message || e}`);
        return { awarded: false, reason: 'error' };
    }
}

/**
 * Take back the commission when the order is refunded. Idempotent; never throws.
 */
export async function reverseReferralOrderCommission(orderId, reason = 'order_refunded') {
    try {
        if (!mongoose.Types.ObjectId.isValid(String(orderId))) return { reversed: false };
        const settings = await getSettings();
        if (settings && settings.orderCommissionReverseOnRefund === false) return { reversed: false, reason: 'disabled' };

        const earning = await FoodReferralEarning.findOneAndUpdate(
            { orderId, status: 'credited' },
            { $set: { status: 'reversed', reversedAt: new Date(), reverseReason: reason } },
            { new: true }
        ).lean();
        if (!earning) return { reversed: false, reason: 'nothing_to_reverse' };

        const amount = Number(earning.amount) || 0;
        const oid = new mongoose.Types.ObjectId(String(earning.referrerId));
        const wallet = await FoodUserWallet.findOne({ userId: oid }).select('balance').lean();
        const allowNegative = settings?.orderCommissionAllowNegativeBalance !== false;
        const take = allowNegative ? amount : Math.min(amount, Math.max(0, Number(wallet?.balance) || 0));

        if (take > 0) {
            await FoodUserWallet.updateOne(
                { userId: oid },
                {
                    $inc: { balance: -take, referralEarnings: -take },
                    $push: {
                        transactions: {
                            $each: [
                                {
                                    type: 'deduction',
                                    amount: take,
                                    status: 'Completed',
                                    createdAt: new Date(),
                                    updatedAt: new Date(),
                                    description: `Referral earning reversed: order ${earning.orderDisplayId || ''} was refunded`.trim(),
                                    metadata: {
                                        source: 'referral_order_commission_reversal',
                                        orderId: String(earning.orderId)
                                    }
                                }
                            ],
                            $position: 0
                        }
                    }
                }
            );
        }

        const txUpdate =
            earning.fundedBy === 'restaurant'
                ? { $inc: { 'amounts.restaurantShare': amount, 'amounts.referralCommission': -amount } }
                : { $inc: { 'amounts.platformNetProfit': amount, 'amounts.referralCommission': -amount } };
        await FoodTransaction.updateOne({ orderId: earning.orderId }, txUpdate).catch(() => {});

        logger.info(`Referral commission ₹${take} reversed for order ${earning.orderId}`);
        return { reversed: true, amount: take };
    } catch (e) {
        logger.warn(`reverseReferralOrderCommission failed: ${e?.message || e}`);
        return { reversed: false, reason: 'error' };
    }
}

// ----- Read APIs -----

export async function getMyReferralEarnings(userId, query = {}) {
    const id = String(userId || '');
    if (!mongoose.Types.ObjectId.isValid(id)) throw new ValidationError('User not found');
    const oid = new mongoose.Types.ObjectId(id);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), 100);
    const filter = { referrerId: oid, status: { $in: ['credited', 'reversed'] } };

    const [items, total, totals, settings] = await Promise.all([
        FoodReferralEarning.find(filter)
            .populate('refereeId', 'name')
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
        FoodReferralEarning.countDocuments(filter),
        FoodReferralEarning.aggregate([
            { $match: { referrerId: oid, status: 'credited' } },
            { $group: { _id: null, total: { $sum: '$amount' }, orders: { $sum: 1 } } }
        ]),
        getSettings()
    ]);

    return {
        program: {
            enabled: Boolean(settings?.orderCommissionEnabled),
            percent: Number(settings?.orderCommissionPercent) || 0,
            repeatPercent: Number(settings?.orderCommissionRepeatPercent ?? settings?.orderCommissionPercent) || 0,
            validityDays: Number(settings?.orderCommissionValidityDays) || 0
        },
        totalEarned: round2(totals[0]?.total || 0),
        earningOrders: totals[0]?.orders || 0,
        items: items.map((e) => ({
            id: String(e._id),
            orderId: String(e.orderId),
            orderDisplayId: e.orderDisplayId,
            friendName: e.refereeId?.name ? String(e.refereeId.name).split(' ')[0] : 'Friend',
            amount: e.amount,
            percent: e.percent,
            status: e.status,
            date: e.createdAt
        })),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    };
}

export async function listReferralEarningsAdmin(query = {}) {
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), 200);
    const filter = {};
    if (['credited', 'reversed', 'skipped'].includes(query.status)) filter.status = query.status;
    if (query.referrerId && mongoose.Types.ObjectId.isValid(String(query.referrerId))) {
        filter.referrerId = new mongoose.Types.ObjectId(String(query.referrerId));
    }
    if (query.from || query.to) {
        filter.createdAt = {};
        if (query.from) filter.createdAt.$gte = new Date(query.from);
        if (query.to) filter.createdAt.$lte = new Date(`${query.to}T23:59:59.999Z`);
    }

    const [items, total, summary] = await Promise.all([
        FoodReferralEarning.find(filter)
            .populate('referrerId', 'name phone')
            .populate('refereeId', 'name phone')
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
        FoodReferralEarning.countDocuments(filter),
        FoodReferralEarning.aggregate([
            { $match: filter },
            { $group: { _id: '$status', amount: { $sum: '$amount' }, count: { $sum: 1 } } }
        ])
    ]);
    const byStatus = Object.fromEntries(summary.map((s) => [s._id, { amount: round2(s.amount), count: s.count }]));

    return {
        summary: {
            credited: byStatus.credited || { amount: 0, count: 0 },
            reversed: byStatus.reversed || { amount: 0, count: 0 },
            skipped: byStatus.skipped || { amount: 0, count: 0 }
        },
        items: items.map((e) => ({
            id: String(e._id),
            orderId: String(e.orderId),
            orderDisplayId: e.orderDisplayId,
            referrer: e.referrerId ? { id: String(e.referrerId._id), name: e.referrerId.name, phone: e.referrerId.phone } : null,
            referee: e.refereeId ? { id: String(e.refereeId._id), name: e.refereeId.name, phone: e.refereeId.phone } : null,
            baseAmount: e.baseAmount,
            percent: e.percent,
            amount: e.amount,
            fundedBy: e.fundedBy,
            status: e.status,
            skipReason: e.skipReason,
            reverseReason: e.reverseReason,
            date: e.createdAt
        })),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    };
}
