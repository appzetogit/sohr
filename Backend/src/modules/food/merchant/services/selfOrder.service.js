import mongoose from 'mongoose';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodItem } from '../../admin/models/food.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodHotelSpot } from '../models/hotelSpot.model.js';
import { ValidationError, ForbiddenError, NotFoundError } from '../../../../core/auth/errors.js';
import { findOrCreateUserByPhone } from '../../../../core/users/user.service.js';
import { loadActiveFeeSettings } from '../../orders/services/order-pricing.service.js';
import * as foodTransactionService from '../../orders/services/foodTransaction.service.js';
import { normalizeOrderForClient } from '../../orders/services/order.helpers.js';
import { getMerchantProgramSettings } from './programSettings.service.js';
import { assertKycApproved } from './kyc.service.js';
import { logger } from '../../../../utils/logger.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
    return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

/** Self-order rules for the merchant app: what it may show and send. */
export async function getSelfOrderConfig(restaurantId) {
    const [settings, r] = await Promise.all([
        getMerchantProgramSettings(),
        FoodRestaurant.findById(restaurantId).select('kyc.status').lean()
    ]);
    return {
        enabled: settings.selfOrder.enabled && settings.hotel.enabled,
        kycApproved: r?.kyc?.status === 'approved',
        kycStatus: r?.kyc?.status || 'not_submitted',
        commissionMode: settings.selfOrder.commissionMode,
        commissionPercent: settings.selfOrder.commissionPercent,
        allowedPaymentModes: settings.selfOrder.allowedPaymentModes
    };
}

/**
 * A verified merchant places an order for a guest at one of its own rooms/tables.
 *
 * The guest pays the merchant directly (cash / UPI / room bill), so the order is
 * born paid and confirmed, is carried by hotel staff, and the only money between
 * platform and merchant is the admin-set commission (see createInitialTransaction).
 */
export async function createSelfOrder(restaurantId, body = {}) {
    const settings = await getMerchantProgramSettings();
    if (!settings.selfOrder.enabled || !settings.hotel.enabled) {
        throw new ForbiddenError('Guest ordering is turned off by the admin');
    }
    await assertKycApproved(restaurantId, 'guest ordering');

    const restaurant = await FoodRestaurant.findById(restaurantId)
        .select('restaurantName status zoneId location addressLine1 area city state pincode')
        .lean();
    if (!restaurant) throw new NotFoundError('Restaurant not found');
    if (restaurant.status !== 'approved') throw new ForbiddenError('Your restaurant is not approved yet');

    if (!mongoose.Types.ObjectId.isValid(String(body.spotId || ''))) throw new ValidationError('Choose a room or table');
    const spot = await FoodHotelSpot.findOne({ _id: body.spotId, restaurantId, isActive: true }).lean();
    if (!spot) throw new ValidationError('That room/table is not one of yours, or it is turned off');

    const paymentMode = String(body.paymentMode || '');
    if (!settings.selfOrder.allowedPaymentModes.includes(paymentMode)) {
        throw new ValidationError(`Payment must be one of: ${settings.selfOrder.allowedPaymentModes.join(', ')}`);
    }

    const guestPhone = normalizePhone(body.guestPhone);
    if (!guestPhone) throw new ValidationError('Enter the guest\'s 10-digit mobile number');
    const guestName = String(body.guestName || '').trim().slice(0, 80) || 'Hotel guest';

    // Items are always re-priced from this restaurant's own menu.
    const lines = Array.isArray(body.items) ? body.items : [];
    if (!lines.length) throw new ValidationError('Add at least one item');
    if (lines.length > 50) throw new ValidationError('At most 50 items per order');
    const ids = [...new Set(lines.map((l) => String(l.itemId || '')))];
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) throw new ValidationError('Invalid menu item');
    const menu = await FoodItem.find({ _id: { $in: ids }, restaurantId, approvalStatus: { $ne: 'rejected' } })
        .select('name price foodType image isAvailable')
        .lean();
    const byId = new Map(menu.map((m) => [String(m._id), m]));
    const items = lines.map((l) => {
        const m = byId.get(String(l.itemId));
        if (!m) throw new ValidationError('Some items are not on your menu any more');
        const quantity = Math.floor(Number(l.quantity) || 0);
        if (quantity < 1 || quantity > 99) throw new ValidationError('Quantity must be between 1 and 99');
        return {
            itemId: String(m._id),
            name: m.name,
            price: Number(m.price) || 0,
            quantity,
            isVeg: m.foodType !== 'Non-Veg',
            image: m.image || ''
        };
    });

    const subtotal = round2(items.reduce((s, it) => s + it.price * it.quantity, 0));
    if (subtotal <= 0) throw new ValidationError('Order total must be more than 0');
    const fee = await loadActiveFeeSettings();
    const gstRate = Number(fee?.gstRate) > 0 ? Math.min(Number(fee.gstRate), 100) : 0;
    const tax = Math.round((subtotal * gstRate) / 100);
    const total = round2(subtotal + tax);

    const percent = Number(settings.selfOrder.commissionPercent) || 0;
    const commissionMode = settings.selfOrder.commissionMode;
    const commissionAmount = round2((subtotal * percent) / 100);

    const user = await findOrCreateUserByPhone({ phone: guestPhone });
    const coords = restaurant.location?.coordinates;
    const hasCoords = Array.isArray(coords) && coords.length === 2 && coords.every(Number.isFinite);
    const now = new Date();

    const order = new FoodOrder({
        userId: user._id,
        restaurantId: restaurant._id,
        zoneId: restaurant.zoneId || undefined,
        orderType: 'MERCHANT_SELF',
        items,
        deliveryAddress: {
            label: 'Other',
            name: guestName,
            fullName: guestName,
            street: `${spot.label}, ${restaurant.restaurantName}`,
            additionalDetails: restaurant.addressLine1 || '',
            city: restaurant.city || restaurant.area || 'NA',
            state: restaurant.state || 'NA',
            zipCode: restaurant.pincode || '',
            phone: guestPhone,
            ...(hasCoords
                ? { latitude: coords[1], longitude: coords[0], location: { type: 'Point', coordinates: coords } }
                : {})
        },
        customerName: guestName,
        customerPhone: guestPhone,
        pricing: {
            subtotal,
            tax,
            gstRate,
            deliveryFee: 0,
            platformFee: 0,
            discount: 0,
            // Platform's cut, for the commission reports. Zero when the merchant earns instead.
            restaurantCommission: commissionMode === 'platform_cut' ? commissionAmount : 0,
            total,
            currency: 'INR'
        },
        // Collected by the merchant; 'cash' is the closest payment method the order schema knows.
        payment: { method: 'cash', status: 'paid', amountDue: 0 },
        orderStatus: 'confirmed',
        dispatch: { status: 'in_house' },
        inHotel: {
            restaurantId: restaurant._id,
            spotId: spot._id,
            spotLabel: spot.label,
            verifiedBy: 'merchant',
            deliveredByHotelStaff: true
        },
        selfOrder: {
            placedByRestaurantId: restaurant._id,
            paymentMode,
            commissionMode,
            commissionPercent: percent,
            commissionAmount
        },
        statusHistory: [
            {
                at: now,
                byRole: 'RESTAURANT',
                byId: restaurant._id,
                from: '',
                to: 'confirmed',
                note: `Guest order for ${spot.label}, paid by ${paymentMode.replace('_', ' ')}`
            }
        ],
        note: String(body.note || '').slice(0, 500),
        riderEarning: 0
    });

    await order.save();

    try {
        await foodTransactionService.createInitialTransaction(order);
    } catch (e) {
        logger.error(`[CRITICAL] Self-order transaction failed for ${order._id}: ${e?.message || e}`);
    }
    logger.info(`Self-order ${order.order_id || order._id} by restaurant ${restaurantId} for ${spot.label}`);
    return normalizeOrderForClient(order);
}

export async function listSelfOrders(restaurantId, query = {}) {
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), 100);
    const filter = { restaurantId: new mongoose.Types.ObjectId(String(restaurantId)), orderType: 'MERCHANT_SELF' };
    const [docs, total, sums] = await Promise.all([
        FoodOrder.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        FoodOrder.countDocuments(filter),
        FoodOrder.aggregate([
            { $match: { ...filter, orderStatus: { $nin: ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'] } } },
            {
                $group: {
                    _id: '$selfOrder.commissionMode',
                    sales: { $sum: '$pricing.total' },
                    commission: { $sum: '$selfOrder.commissionAmount' },
                    count: { $sum: 1 }
                }
            }
        ])
    ]);
    const cut = sums.find((s) => s._id === 'platform_cut');
    const earn = sums.find((s) => s._id === 'merchant_earns');
    return {
        summary: {
            orders: sums.reduce((s, x) => s + x.count, 0),
            sales: round2(sums.reduce((s, x) => s + x.sales, 0)),
            commissionOwedToPlatform: round2(cut?.commission || 0),
            commissionEarned: round2(earn?.commission || 0)
        },
        orders: docs.map(normalizeOrderForClient),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    };
}
