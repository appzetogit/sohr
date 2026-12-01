import crypto from 'crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { FoodDineInSettings } from '../models/dineInSettings.model.js';
import { FoodTableBooking } from '../models/tableBooking.model.js';
import { FoodHotelSpot } from '../../merchant/models/hotelSpot.model.js';
import { FoodOrder } from '../../orders/models/order.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import { haversineKm, parseGeoPoint } from '../../shared/geo.utils.js';
import { createCashfreeOrder, isCashfreeConfigured } from '../../orders/helpers/cashfree.helper.js';
import * as userWalletService from '../../user/services/userWallet.service.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { logger } from '../../../../utils/logger.js';
import { computeTableCharge, istParts } from './tableCharge.js';

const IN_RESTAURANT = ['self_service', 'dine_in'];
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const oid = (id, what = 'ID') => {
    if (!mongoose.Types.ObjectId.isValid(String(id || ''))) throw new ValidationError(`Invalid ${what}`);
    return new mongoose.Types.ObjectId(String(id));
};
const parse = (schema, body) => {
    const r = schema.safeParse(body || {});
    if (!r.success) {
        const i = r.error.issues[0];
        throw new ValidationError(i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message);
    }
    return r.data;
};
const escapeHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Lazy: order.service imports this file, so import it back only when needed.
const orderService = () => import('../../orders/services/order.service.js');

// ---------------------------------------------------------------- settings

// Read-only: defaults come from the schema, so nothing is written until the restaurant saves.
export async function getSettings(restaurantId) {
    const doc = await FoodDineInSettings.findOne({ restaurantId: oid(restaurantId, 'restaurant') }).lean();
    return presentSettings(doc || new FoodDineInSettings({ restaurantId: oid(restaurantId, 'restaurant') }).toObject());
}

function presentSettings(doc) {
    return {
        complimentaryItem: {
            enabled: doc?.complimentaryItem?.enabled !== false,
            name: doc?.complimentaryItem?.name || ''
        },
        tableBooking: {
            enabled: doc?.tableBooking?.enabled !== false,
            slotMinutes: doc?.tableBooking?.slotMinutes ?? 90,
            weekendExtraPercent: doc?.tableBooking?.weekendExtraPercent ?? 0,
            peakStart: doc?.tableBooking?.peakStart || '19:00',
            peakEnd: doc?.tableBooking?.peakEnd || '22:00',
            peakExtraPercent: doc?.tableBooking?.peakExtraPercent ?? 0,
            festivals: doc?.tableBooking?.festivals || []
        }
    };
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const settingsSchema = z.object({
    complimentaryItem: z
        .object({ enabled: z.boolean().optional(), name: z.string().trim().max(80).optional() })
        .optional(),
    tableBooking: z
        .object({
            enabled: z.boolean().optional(),
            slotMinutes: z.number().int().min(15).max(600).optional(),
            weekendExtraPercent: z.number().min(0).max(500).optional(),
            peakStart: hhmm.optional(),
            peakEnd: hhmm.optional(),
            peakExtraPercent: z.number().min(0).max(500).optional(),
            festivals: z
                .array(
                    z.object({
                        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Festival date must be YYYY-MM-DD'),
                        name: z.string().trim().max(60).optional(),
                        extraPercent: z.number().min(0).max(500)
                    })
                )
                .max(100)
                .optional()
        })
        .optional()
});

export async function updateSettings(restaurantId, body) {
    const dto = parse(settingsSchema, body);
    const $set = {};
    for (const section of ['complimentaryItem', 'tableBooking']) {
        for (const [k, v] of Object.entries(dto[section] || {})) $set[`${section}.${k}`] = v;
    }
    const doc = await FoodDineInSettings.findOneAndUpdate(
        { restaurantId: oid(restaurantId, 'restaurant') },
        { $set, $setOnInsert: { restaurantId: oid(restaurantId, 'restaurant') } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    return presentSettings(doc);
}

/** What the customer app needs before showing the inside-the-restaurant flows. */
export async function publicConfig(restaurantId) {
    const s = await getSettings(restaurantId);
    return {
        complimentaryItem: s.complimentaryItem.enabled ? s.complimentaryItem.name : '',
        tableBookingEnabled: s.tableBooking.enabled,
        slotMinutes: s.tableBooking.slotMinutes,
        radiusMeters: dineInRadiusMeters()
    };
}

// ---------------------------------------------------------------- tables (restaurant)

function presentTable(t) {
    return {
        id: String(t._id),
        label: t.label,
        capacity: t.capacity ?? 4,
        bookingCharge: t.bookingCharge ?? 0,
        tableType: t.tableType || 'Standard',
        isActive: t.isActive !== false
    };
}

const tableSchema = z.object({
    label: z.string().trim().min(1, 'Table name required').max(60),
    capacity: z.number().int().min(1).max(100),
    bookingCharge: z.number().min(0).max(100000),
    tableType: z.string().trim().max(40).optional(),
    isActive: z.boolean().optional()
});

export async function listTables(restaurantId) {
    const rows = await FoodHotelSpot.find({ restaurantId: oid(restaurantId), type: 'table' }).sort({ label: 1 }).lean();
    return rows.map(presentTable);
}

export async function createTable(restaurantId, body) {
    const dto = parse(tableSchema, body);
    try {
        const doc = await FoodHotelSpot.create({
            ...dto,
            restaurantId: oid(restaurantId),
            type: 'table',
            qrSecret: crypto.randomBytes(16).toString('hex')
        });
        return presentTable(doc);
    } catch (e) {
        if (e?.code === 11000) throw new ValidationError(`A table or room named "${dto.label}" already exists`);
        throw e;
    }
}

export async function updateTable(restaurantId, tableId, body) {
    const dto = parse(tableSchema.partial(), body);
    const doc = await FoodHotelSpot.findOneAndUpdate(
        { _id: oid(tableId, 'table'), restaurantId: oid(restaurantId), type: 'table' },
        { $set: dto },
        { new: true }
    ).lean();
    if (!doc) throw new NotFoundError('Table not found');
    return presentTable(doc);
}

export async function deleteTable(restaurantId, tableId) {
    const _id = oid(tableId, 'table');
    const upcoming = await FoodTableBooking.exists({ tableId: _id, status: { $in: ['booked', 'seated'] }, endAt: { $gt: new Date() } });
    if (upcoming) throw new ValidationError('This table has upcoming bookings. Turn it off instead, or cancel them first.');
    const r = await FoodHotelSpot.deleteOne({ _id, restaurantId: oid(restaurantId), type: 'table' });
    if (!r.deletedCount) throw new NotFoundError('Table not found');
    return { deleted: true };
}

// ---------------------------------------------------------------- bookings

const ACTIVE_BOOKING = ['booked', 'seated'];

async function busyTableIds(restaurantId, startAt, endAt, exceptBookingId = null) {
    const rows = await FoodTableBooking.find({
        restaurantId,
        status: { $in: ACTIVE_BOOKING },
        startAt: { $lt: endAt },
        endAt: { $gt: startAt },
        ...(exceptBookingId ? { _id: { $ne: exceptBookingId } } : {})
    })
        .select('tableId')
        .lean();
    return new Set(rows.map((r) => String(r.tableId)));
}

function parseStart(at) {
    const startAt = at ? new Date(at) : new Date();
    if (Number.isNaN(startAt.getTime())) throw new ValidationError('Invalid booking time');
    const now = Date.now();
    if (startAt.getTime() < now - 15 * 60 * 1000) throw new ValidationError('Booking time is in the past');
    if (startAt.getTime() > now + 30 * 24 * 60 * 60 * 1000) throw new ValidationError('Tables can be booked up to 30 days ahead');
    return startAt;
}

/** Tables for the customer, with today's price and whether each is free at `at`. */
export async function listTablesForCustomer(restaurantId, { at, guests } = {}) {
    const rid = oid(restaurantId, 'restaurant');
    const settings = (await getSettings(rid)).tableBooking;
    if (!settings.enabled) throw new ValidationError('Table booking is not available right now');
    const startAt = parseStart(at);
    const endAt = new Date(startAt.getTime() + settings.slotMinutes * 60 * 1000);
    const [tables, busy] = await Promise.all([
        FoodHotelSpot.find({ restaurantId: rid, type: 'table', isActive: true }).sort({ capacity: 1, label: 1 }).lean(),
        busyTableIds(rid, startAt, endAt)
    ]);
    const need = Number(guests) || 1;
    return {
        startAt,
        endAt,
        tables: tables.map((t) => {
            const { charge, notes } = computeTableCharge(t.bookingCharge, settings, startAt);
            return {
                ...presentTable(t),
                charge,
                chargeNotes: notes,
                available: !busy.has(String(t._id)) && (t.capacity ?? 4) >= need
            };
        })
    };
}

const bookingSchema = z.object({
    restaurantId: z.string().min(1),
    tableId: z.string().min(1),
    guests: z.number().int().min(1).max(100),
    startAt: z.string().datetime().optional(),
    paymentMethod: z.enum(['wallet', 'counter']).default('counter')
});

function presentBooking(b) {
    return {
        id: String(b._id),
        restaurantId: String(b.restaurantId),
        tableId: String(b.tableId),
        tableLabel: b.tableLabel,
        guests: b.guests,
        startAt: b.startAt,
        endAt: b.endAt,
        charge: b.charge,
        chargeNotes: b.chargeNotes || [],
        payment: b.payment,
        status: b.status,
        customerName: b.customerName,
        customerPhone: b.customerPhone,
        createdAt: b.createdAt
    };
}

export async function createBooking(userId, body) {
    const dto = parse(bookingSchema, body);
    const rid = oid(dto.restaurantId, 'restaurant');
    const settings = (await getSettings(rid)).tableBooking;
    if (!settings.enabled) throw new ValidationError('Table booking is not available right now');
    const table = await FoodHotelSpot.findOne({ _id: oid(dto.tableId, 'table'), restaurantId: rid, type: 'table', isActive: true }).lean();
    if (!table) throw new NotFoundError('Table not found');
    if (dto.guests > (table.capacity ?? 4)) throw new ValidationError(`Table ${table.label} seats ${table.capacity} people`);

    const startAt = parseStart(dto.startAt);
    const endAt = new Date(startAt.getTime() + settings.slotMinutes * 60 * 1000);
    // ponytail: check-then-insert, two people tapping the same table in the same second can both win; add a lock if that shows up.
    if ((await busyTableIds(rid, startAt, endAt)).has(String(table._id))) {
        throw new ValidationError(`Table ${table.label} was just booked for that time. Please pick another.`);
    }

    const { charge, notes } = computeTableCharge(table.bookingCharge, settings, startAt);
    const user = await FoodUser.findById(userId).select('name phone').lean();
    const booking = new FoodTableBooking({
        userId: oid(userId, 'user'),
        restaurantId: rid,
        tableId: table._id,
        tableLabel: table.label,
        guests: dto.guests,
        startAt,
        endAt,
        charge,
        chargeNotes: notes,
        payment: { method: charge > 0 ? dto.paymentMethod : 'counter', status: charge > 0 ? 'pending' : 'paid' },
        customerName: user?.name || '',
        customerPhone: user?.phone || ''
    });
    if (charge > 0 && dto.paymentMethod === 'wallet') {
        await userWalletService.deductWalletBalance(userId, charge, `Table ${table.label} booking`, { tableBookingId: booking._id });
        booking.payment.status = 'paid';
    }
    await booking.save();
    emit(rooms.restaurant(rid), 'table_booking_update', presentBooking(booking));
    return presentBooking(booking);
}

export async function listMyBookings(userId) {
    const rows = await FoodTableBooking.find({ userId: oid(userId) }).sort({ startAt: -1 }).limit(50).lean();
    return rows.map(presentBooking);
}

export async function cancelMyBooking(userId, bookingId) {
    const b = await FoodTableBooking.findOne({ _id: oid(bookingId, 'booking'), userId: oid(userId) });
    if (!b) throw new NotFoundError('Booking not found');
    if (b.status !== 'booked') throw new ValidationError('Only a booking you have not been seated for can be cancelled');
    b.status = 'cancelled';
    if (b.payment.method === 'wallet' && b.payment.status === 'paid' && b.charge > 0) {
        await userWalletService.refundWalletBalance(userId, b.charge, `Table ${b.tableLabel} booking cancelled`, { tableBookingId: b._id });
        b.payment.status = 'refunded';
    }
    await b.save();
    emit(rooms.restaurant(b.restaurantId), 'table_booking_update', presentBooking(b));
    return presentBooking(b);
}

export async function listBookingsForRestaurant(restaurantId, { date } = {}) {
    const filter = { restaurantId: oid(restaurantId) };
    if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ValidationError('date must be YYYY-MM-DD');
        const start = new Date(`${date}T00:00:00+05:30`);
        filter.startAt = { $gte: start, $lt: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
    } else {
        filter.endAt = { $gte: new Date(Date.now() - 12 * 60 * 60 * 1000) };
    }
    const rows = await FoodTableBooking.find(filter).sort({ startAt: 1 }).limit(300).lean();
    return rows.map(presentBooking);
}

const NEXT_BOOKING_STATUS = { booked: ['seated', 'cancelled'], seated: ['completed'], completed: [], cancelled: [] };

export async function updateBookingForRestaurant(restaurantId, bookingId, body) {
    const dto = parse(
        z.object({ status: z.enum(['seated', 'completed', 'cancelled']).optional(), paid: z.boolean().optional() }),
        body
    );
    const b = await FoodTableBooking.findOne({ _id: oid(bookingId, 'booking'), restaurantId: oid(restaurantId) });
    if (!b) throw new NotFoundError('Booking not found');
    if (dto.status && dto.status !== b.status) {
        if (!NEXT_BOOKING_STATUS[b.status].includes(dto.status)) {
            throw new ValidationError(`A ${b.status} booking cannot be marked ${dto.status}`);
        }
        b.status = dto.status;
        if (dto.status === 'cancelled' && b.payment.method === 'wallet' && b.payment.status === 'paid' && b.charge > 0) {
            await userWalletService.refundWalletBalance(b.userId, b.charge, `Table ${b.tableLabel} booking cancelled by restaurant`, { tableBookingId: b._id });
            b.payment.status = 'refunded';
        }
    }
    if (dto.paid === true && b.payment.status === 'pending') b.payment.status = 'paid';
    await b.save();
    emit(rooms.user(b.userId), 'table_booking_update', presentBooking(b));
    return presentBooking(b);
}

/** Ordering from the table seats the booking (again, if a paid bill had completed it). */
export async function markBookingSeated(bookingId) {
    await FoodTableBooking.updateOne(
        { _id: bookingId, status: { $in: ['booked', 'completed'] } },
        { $set: { status: 'seated' } }
    );
}

/** The table's bill is paid: the visit is over and the table is free for others. */
export async function markBookingCompleted(bookingId) {
    if (!bookingId) return;
    await FoodTableBooking.updateOne({ _id: bookingId, status: 'seated' }, { $set: { status: 'completed' } });
}

// ---------------------------------------------------------------- ordering inside the restaurant

function dineInRadiusMeters() {
    const v = Number(process.env.DINE_IN_RADIUS_METERS);
    return Number.isFinite(v) && v > 0 ? v : 300;
}

/** Throws unless the phone says the customer is at the restaurant (skipped if the restaurant has no pin). */
export function assertCustomerAtRestaurant(restaurant, deviceLocation) {
    const here = parseGeoPoint(restaurant?.location);
    if (!here) return;
    const lat = Number(deviceLocation?.latitude);
    const lng = Number(deviceLocation?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new ValidationError('Turn on location so we can confirm you are inside the restaurant');
    }
    const meters = haversineKm(here.lat, here.lng, lat, lng) * 1000;
    const limit = dineInRadiusMeters() + Math.min(Number(deviceLocation?.accuracy) || 0, 100);
    if (meters > limit) {
        throw new ValidationError(
            `You seem to be ${Math.round(meters)} m away from ${restaurant.restaurantName || 'the restaurant'}. Self service and table orders work only inside the restaurant.`
        );
    }
}

/**
 * Validates the inside-the-restaurant part of a new order. Called by createOrder.
 * Returns the fields to store on the order.
 */
export async function resolveDineInContext(userId, dto, restaurant) {
    const serviceType = IN_RESTAURANT.includes(dto.serviceType) ? dto.serviceType : 'delivery';
    const settings = await getSettings(restaurant._id);
    const complimentaryItem = settings.complimentaryItem.enabled ? settings.complimentaryItem.name : '';
    if (serviceType === 'delivery') return { serviceType, complimentaryItem };

    assertCustomerAtRestaurant(restaurant, dto.deviceLocation);
    if (serviceType === 'self_service') return { serviceType, complimentaryItem };

    const booking = await FoodTableBooking.findOne({
        _id: oid(dto.tableBookingId, 'table booking'),
        userId: oid(userId),
        restaurantId: restaurant._id
    }).lean();
    if (!booking) throw new ValidationError('Table booking not found');
    // A completed booking can order another round while its slot lasts (it is
    // completed when a bill is paid, not when the guests leave).
    // ponytail: the reopened table is not re-checked against a booking made after it was freed.
    const reopenable = booking.status === 'completed' && Date.now() <= new Date(booking.endAt).getTime();
    if (!ACTIVE_BOOKING.includes(booking.status) && !reopenable) {
        throw new ValidationError(`This table booking is ${booking.status}`);
    }
    const now = Date.now();
    if (now < new Date(booking.startAt).getTime() - 30 * 60 * 1000 || now > new Date(booking.endAt).getTime() + 60 * 60 * 1000) {
        throw new ValidationError('You can order from your table only around your booking time');
    }
    return { serviceType, complimentaryItem, tableBookingId: booking._id, tableLabel: booking.tableLabel };
}

async function loadMyOrder(userId, orderId) {
    const order = await FoodOrder.findOne({ _id: oid(orderId, 'order'), userId: oid(userId) });
    if (!order) throw new NotFoundError('Order not found');
    return order;
}

/** Self-service: the customer slides "collected" at the counter. */
export async function collectOrder(userId, orderId) {
    const order = await loadMyOrder(userId, orderId);
    if (order.serviceType !== 'self_service') throw new ValidationError('Only self-service orders are collected at the counter');
    if (order.orderStatus === 'picked_up' && order.collectedAt) return present(order);
    if (order.orderStatus !== 'ready_for_pickup') throw new ValidationError('Your order is not ready yet');

    const from = order.orderStatus;
    order.orderStatus = 'picked_up';
    order.collectedAt = new Date();
    order.statusHistory.push({ at: order.collectedAt, byRole: 'USER', byId: order.userId, from, to: 'picked_up', note: 'Collected at the counter' });
    await order.save();
    broadcast(order);
    return present(order);
}

/** Pay a collected self-service order, or a dine-in order once food is served. */
export async function payOrder(userId, orderId, body) {
    const { method } = parse(z.object({ method: z.enum(['wallet', 'online', 'counter']) }), body);
    const order = await loadMyOrder(userId, orderId);
    if (!IN_RESTAURANT.includes(order.serviceType)) throw new ValidationError('This order is not paid this way');
    if (order.payment?.status === 'paid') return { order: present(order), paid: true };
    const ready =
        order.serviceType === 'self_service'
            ? order.orderStatus === 'picked_up'
            : ['ready_for_pickup', 'picked_up'].includes(order.orderStatus);
    if (!ready) {
        throw new ValidationError(
            order.serviceType === 'self_service' ? 'Collect your order at the counter first' : 'You can pay once your food is served'
        );
    }
    const total = round2(order.pricing?.total);
    const svc = await orderService();

    if (method === 'counter') {
        // Staff take cash / UPI / card at the counter and mark it paid from the restaurant app.
        order.payment.method = 'cash';
        order.payment.status = 'cod_pending';
        await order.save();
        return { order: present(order), paid: false, payAtCounter: true };
    }

    if (method === 'wallet') {
        await userWalletService.deductWalletBalance(userId, total, `Payment for order #${order.order_id || order._id}`, { orderId: order._id });
        order.payment.method = 'wallet';
        order.payment.status = 'paid';
        await order.save();
        const done = await svc.updateOrderStatusRestaurant(order._id, order.restaurantId, 'delivered', 'Paid from wallet');
        return { order: done, paid: true };
    }

    if (!isCashfreeConfigured()) throw new ValidationError('Online payment is not available right now. Please pay at the counter.');
    const customer = await FoodUser.findById(order.userId).select('name email phone').lean();
    const cashfree = await createCashfreeOrder({
        orderId: `order_${order._id}_${Date.now().toString(36)}`,
        amount: total,
        purpose: 'order',
        ref: order._id.toString(),
        customerId: `user_${order.userId}`,
        customerPhone: customer?.phone,
        customerName: customer?.name,
        customerEmail: customer?.email
    });
    order.payment.method = 'razorpay';
    order.payment.status = 'created';
    order.payment.razorpay = { orderId: cashfree.orderId, paymentId: '', signature: '' };
    await order.save();
    // Finish with POST /orders/verify-payment, exactly like a normal online order.
    return { order: present(order), paid: false, cashfree };
}

function present(order) {
    const o = order.toObject ? order.toObject() : order;
    return { ...o, orderMongoId: String(o._id), orderId: o.order_id || String(o._id), status: o.orderStatus };
}

function emit(room, event, payload) {
    try {
        getIO()?.to(room).emit(event, payload);
    } catch (err) {
        logger.warn(`dine-in socket emit failed: ${err?.message || err}`);
    }
}

function broadcast(order) {
    const payload = { orderId: String(order._id), orderMongoId: String(order._id), orderStatus: order.orderStatus, status: order.orderStatus };
    emit(rooms.restaurant(order.restaurantId), 'order_status_update', payload);
    emit(rooms.user(order.userId), 'order_status_update', payload);
    emit(rooms.tracking(order._id), 'order_status_update', payload);
}

// ---------------------------------------------------------------- bill

const publicBase = () =>
    String(process.env.PUBLIC_API_URL || process.env.PUBLIC_APP_URL || 'https://sohr.in').replace(/\/+$/, '');

/** URL inside the bill QR. Security opens it on any phone camera to check the bill. */
export function billVerifyUrl(order) {
    return `${publicBase()}/api/v1/food/dinein/bill/${order._id}?c=${encodeURIComponent(order.billCode || '')}`;
}

const money = (n) => `₹${round2(n).toFixed(2)}`;
const pageShell = (title, body) =>
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:16px;color:#181C2E;background:#fff}` +
    `.card{max-width:480px;margin:0 auto}h1{font-size:20px;margin:0 0 4px;color:#9E6512}.muted{color:#6B7280;font-size:13px}` +
    `table{width:100%;border-collapse:collapse;margin-top:12px;font-size:14px}td{padding:6px 0;border-bottom:1px solid #eee}td.r{text-align:right}` +
    `.tot td{font-weight:700;border-top:2px solid #181C2E}.badge{display:inline-block;padding:8px 14px;border-radius:8px;font-weight:700;font-size:18px;margin:12px 0}` +
    `.ok{background:#E6F4EA;color:#1E8E3E}.bad{background:#FCE8E6;color:#D93025}.warn{background:#FFF8E7;color:#D97706}.gift{background:#FAEFDD;color:#9E6512;padding:8px;border-radius:8px;margin-top:10px;font-size:14px}</style>` +
    `</head><body><div class="card">${body}</div></body></html>`;

async function billParts(order) {
    const r = await FoodRestaurant.findById(order.restaurantId)
        .select('restaurantName addressLine1 area city state pincode gstRegistered gstNumber gstLegalName fssaiNumber')
        .lean();
    const p = order.pricing || {};
    const rows = (order.items || [])
        .map((it) => `<tr><td>${escapeHtml(it.name)}${it.variantName ? ` (${escapeHtml(it.variantName)})` : ''} × ${it.quantity}</td><td class="r">${money((Number(it.price) || 0) * (Number(it.quantity) || 1))}</td></tr>`)
        .join('');
    const line = (label, v, neg = false) => (Number(v) ? `<tr><td>${label}</td><td class="r">${neg ? '−' : ''}${money(v)}</td></tr>` : '');
    const where =
        order.serviceType === 'dine_in' ? `Dine-in · Table ${escapeHtml(order.tableLabel)}` : order.serviceType === 'self_service' ? 'Self service' : 'Delivery';
    const header =
        `<h1>${escapeHtml(r?.gstLegalName || r?.restaurantName || 'Restaurant')}</h1>` +
        `<div class="muted">${escapeHtml([r?.addressLine1, r?.area, r?.city, r?.state, r?.pincode].filter(Boolean).join(', '))}</div>` +
        (r?.gstNumber ? `<div class="muted">GSTIN: ${escapeHtml(r.gstNumber)}</div>` : '') +
        (r?.fssaiNumber ? `<div class="muted">FSSAI: ${escapeHtml(r.fssaiNumber)}</div>` : '') +
        `<p class="muted">Tax invoice · Order #${escapeHtml(order.displayNumber || order.order_id || order._id)} · ${where}<br>${new Date(order.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</p>`;
    const items =
        `<table>${rows}` +
        line('Item total', p.subtotal) +
        line('Discount', p.discount, true) +
        line(`GST${p.gstRate ? ` (${p.gstRate}%)` : ''}`, p.tax) +
        line('Packaging', p.packagingFee) +
        line('Platform fee', p.platformFee) +
        line('Delivery fee', p.deliveryFee) +
        line('Delivery fee GST', p.deliveryFeeGst) +
        `<tr class="tot"><td>Total</td><td class="r">${money(p.total)}</td></tr></table>` +
        (order.complimentaryItem ? `<div class="gift">🎁 Complimentary: ${escapeHtml(order.complimentaryItem)}</div>` : '');
    return { header, items };
}

export async function invoiceHtml(userId, orderId) {
    const order = await loadMyOrder(userId, orderId);
    const { header, items } = await billParts(order);
    const paid = order.payment?.status === 'paid';
    return pageShell(
        'Bill',
        header + items + `<p class="muted">Payment: ${paid ? `Paid (${escapeHtml(order.payment.method)})` : 'Not paid yet'}</p>`
    );
}

/** Opened by security scanning the bill QR. No login: the code in the URL is the proof. */
export async function verifyBillHtml(orderId, code) {
    const order = mongoose.Types.ObjectId.isValid(String(orderId)) ? await FoodOrder.findById(orderId) : null;
    const codeOk =
        order?.billCode &&
        String(code || '').length === order.billCode.length &&
        crypto.timingSafeEqual(Buffer.from(String(code)), Buffer.from(order.billCode));
    if (!codeOk) {
        return pageShell('Invalid bill', `<div class="badge bad">✗ NOT A VALID BILL</div><p>Do not let the customer leave. Ask them to show the bill again or call the counter.</p>`);
    }
    const { header, items } = await billParts(order);
    const paid = order.payment?.status === 'paid';
    let status;
    if (!paid) status = `<div class="badge bad">✗ NOT PAID</div><p>Send the customer back to the counter.</p>`;
    else if (order.exitVerifiedAt) {
        status = `<div class="badge warn">⚠ PAID — already checked at ${order.exitVerifiedAt.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}</div><p>This bill was already used to leave once. Check the customer matches.</p>`;
    } else {
        status = `<div class="badge ok">✓ PAID — OK TO LEAVE</div>`;
        await FoodOrder.updateOne({ _id: order._id, exitVerifiedAt: null }, { $set: { exitVerifiedAt: new Date() } });
    }
    return pageShell('Bill check', status + header + items);
}

export { computeTableCharge, istParts };
