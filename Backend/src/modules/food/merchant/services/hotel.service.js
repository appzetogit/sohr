import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { FoodHotelSpot } from '../models/hotelSpot.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { ValidationError, NotFoundError, ForbiddenError } from '../../../../core/auth/errors.js';
import { config } from '../../../../config/env.js';
import { getMerchantProgramSettings } from './programSettings.service.js';
import { assertKycApproved } from './kyc.service.js';

// Derived keys: a hotel token can never pass as a login token, or the other way round.
const baseSecret = () => String(config.jwtAccessSecret || process.env.JWT_SECRET || 'dev-secret');
const qrKey = () => `${baseSecret()}:hotel-qr`;
const sessionKey = () => `${baseSecret()}:hotel-session`;

const QR_BASE_URL = () =>
    String(process.env.HOTEL_QR_BASE_URL || process.env.PUBLIC_APP_URL || 'https://sohr.in').replace(/\/+$/, '');

function signSpot(restaurantId, spotId, qrSecret) {
    return crypto
        .createHmac('sha256', qrKey())
        .update(`${restaurantId}.${spotId}.${qrSecret}`)
        .digest('hex')
        .slice(0, 24);
}

function safeEqual(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function buildQrUrl(restaurantId, spot, qrSecret) {
    const sig = signSpot(String(restaurantId), String(spot._id), qrSecret);
    const q = new URLSearchParams({ r: String(restaurantId), s: String(spot._id), sig });
    return `${QR_BASE_URL()}/food/user/hotel?${q.toString()}`;
}

function presentSpot(spot, restaurantId, qrSecret) {
    return {
        id: String(spot._id),
        label: spot.label,
        type: spot.type,
        isActive: spot.isActive !== false,
        qrUrl: qrSecret ? buildQrUrl(restaurantId, spot, qrSecret) : null,
        createdAt: spot.createdAt
    };
}

async function assertHotelFeatureOn() {
    const settings = await getMerchantProgramSettings();
    if (!settings.hotel.enabled) throw new ForbiddenError('Hotel features are turned off by the admin');
    return settings;
}

// ----- Merchant: rooms / tables -----

export async function listSpots(restaurantId) {
    const spots = await FoodHotelSpot.find({ restaurantId }).select('+qrSecret').sort({ type: 1, label: 1 }).lean();
    return spots.map((s) => presentSpot(s, restaurantId, s.qrSecret));
}

export async function createSpots(restaurantId, body = {}) {
    await assertHotelFeatureOn();
    await assertKycApproved(restaurantId, 'hotel rooms & tables');
    const type = ['room', 'table', 'lobby', 'other'].includes(body.type) ? body.type : 'room';

    // Either one label, or a bulk range: prefix + from..to (e.g. "Room " 101..120).
    let labels = [];
    if (body.label) labels = [String(body.label).trim()];
    else if (body.from !== undefined && body.to !== undefined) {
        const from = parseInt(body.from, 10);
        const to = parseInt(body.to, 10);
        if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) throw new ValidationError('Invalid range');
        if (to - from > 300) throw new ValidationError('At most 300 spots at a time');
        const prefix = String(body.prefix ?? '').slice(0, 30);
        for (let n = from; n <= to; n += 1) labels.push(`${prefix}${n}`.trim());
    }
    labels = [...new Set(labels.filter(Boolean).map((l) => l.slice(0, 60)))];
    if (!labels.length) throw new ValidationError('Give a label, or a from/to range');

    const existing = await FoodHotelSpot.find({ restaurantId, label: { $in: labels } }).select('label').lean();
    const taken = new Set(existing.map((e) => e.label));
    const fresh = labels.filter((l) => !taken.has(l));
    if (fresh.length) {
        await FoodHotelSpot.insertMany(
            fresh.map((label) => ({ restaurantId, label, type, qrSecret: crypto.randomBytes(16).toString('hex') }))
        );
    }
    return { created: fresh.length, skipped: labels.length - fresh.length, spots: await listSpots(restaurantId) };
}

export async function updateSpot(restaurantId, spotId, body = {}) {
    const $set = {};
    if (body.label !== undefined) {
        const label = String(body.label).trim().slice(0, 60);
        if (!label) throw new ValidationError('Label is required');
        $set.label = label;
    }
    if (body.isActive !== undefined) $set.isActive = Boolean(body.isActive);
    if (body.type !== undefined && ['room', 'table', 'lobby', 'other'].includes(body.type)) $set.type = body.type;
    const res = await FoodHotelSpot.updateOne({ _id: spotId, restaurantId }, { $set });
    if (!res.matchedCount) throw new NotFoundError('Room/table not found');
    return listSpots(restaurantId);
}

/** New QR for a spot: every printed copy of the old one stops working. */
export async function rotateSpotQr(restaurantId, spotId) {
    const res = await FoodHotelSpot.updateOne(
        { _id: spotId, restaurantId },
        { $set: { qrSecret: crypto.randomBytes(16).toString('hex') } }
    );
    if (!res.matchedCount) throw new NotFoundError('Room/table not found');
    return listSpots(restaurantId);
}

export async function deleteSpot(restaurantId, spotId) {
    const res = await FoodHotelSpot.deleteOne({ _id: spotId, restaurantId });
    if (!res.deletedCount) throw new NotFoundError('Room/table not found');
    return listSpots(restaurantId);
}

// ----- Customer: scan QR -> hotel session -----

/** Exchange a scanned QR for a short-lived token the cart sends with its pricing call. */
export async function startHotelSession(userId, { r, s, sig } = {}) {
    const settings = await assertHotelFeatureOn();
    if (!mongoose.Types.ObjectId.isValid(String(r)) || !mongoose.Types.ObjectId.isValid(String(s))) {
        throw new ValidationError('This QR code is not valid');
    }
    const spot = await FoodHotelSpot.findOne({ _id: s, restaurantId: r }).select('+qrSecret').lean();
    if (!spot || !spot.isActive || !safeEqual(sig, signSpot(String(r), String(s), spot.qrSecret))) {
        throw new ValidationError('This QR code is not valid any more. Ask the hotel staff for a new one.');
    }
    const restaurant = await FoodRestaurant.findById(r).select('restaurantName status kyc.status').lean();
    if (!restaurant || restaurant.status !== 'approved') throw new ValidationError('This hotel is not available');

    const hours = Number(settings.hotel.sessionHours) || 3;
    const token = jwt.sign(
        { typ: 'hotel_session', rid: String(r), sid: String(s), uid: String(userId || '') },
        sessionKey(),
        { expiresIn: `${hours}h` }
    );
    return {
        hotelSessionToken: token,
        expiresInSeconds: hours * 3600,
        restaurantId: String(r),
        restaurantName: restaurant.restaurantName,
        spot: { id: String(spot._id), label: spot.label, type: spot.type }
    };
}

function readHotelSession(token, userId) {
    if (!token) return null;
    try {
        const p = jwt.verify(String(token), sessionKey());
        if (p?.typ !== 'hotel_session') return null;
        // Token is bound to the customer who scanned, so it cannot be shared around.
        if (p.uid && userId && String(p.uid) !== String(userId)) return null;
        return p;
    } catch {
        return null;
    }
}

function distanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

function restaurantLatLng(restaurant) {
    const c = restaurant?.location?.coordinates;
    if (Array.isArray(c) && c.length === 2 && c.every(Number.isFinite) && !(c[0] === 0 && c[1] === 0)) {
        return { lat: c[1], lng: c[0] };
    }
    const lat = Number(restaurant?.location?.latitude);
    const lng = Number(restaurant?.location?.longitude);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * Is the customer inside `restaurant`'s hotel right now?
 *
 * @returns {{ ok: true, verifiedBy, spotId, spotLabel, distanceMeters } | { ok: false, reason }}
 */
export async function checkInsideHotel({ userId, restaurant, hotelSessionToken, deviceLocation, radiusMeters }) {
    const settings = await getMerchantProgramSettings();
    if (!settings.hotel.enabled) return { ok: false, reason: 'Hotel promos are turned off right now.' };
    const mode = settings.hotel.verificationMode;
    const name = restaurant?.restaurantName || 'the hotel';

    if (mode === 'qr' || mode === 'qr_or_gps') {
        const session = readHotelSession(hotelSessionToken, userId);
        if (session && String(session.rid) === String(restaurant._id)) {
            const spot = await FoodHotelSpot.findOne({ _id: session.sid, restaurantId: restaurant._id, isActive: true })
                .select('label')
                .lean();
            if (spot) {
                return { ok: true, verifiedBy: 'qr', spotId: String(spot._id), spotLabel: spot.label, distanceMeters: null };
            }
        }
        if (mode === 'qr') {
            return { ok: false, reason: `This code works only inside ${name}. Scan the QR code at your room or table.` };
        }
    }

    // GPS: the phone's live fix, never the saved address (that is trivially editable).
    const lat = Number(deviceLocation?.latitude ?? deviceLocation?.lat);
    const lng = Number(deviceLocation?.longitude ?? deviceLocation?.lng);
    const accuracy = Number(deviceLocation?.accuracy);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return { ok: false, reason: `This code works only inside ${name}. Turn on location or scan the QR at your table.` };
    }
    if (Number.isFinite(accuracy) && accuracy > settings.hotel.maxGpsAccuracyMeters) {
        return { ok: false, reason: 'Your location is not precise enough. Move near a window or scan the QR at your table.' };
    }
    const hotel = restaurantLatLng(restaurant);
    if (!hotel) return { ok: false, reason: `${name} has no map location set, so this code cannot be checked.` };
    const radius = Number(radiusMeters) || settings.hotel.defaultRadiusMeters;
    const d = distanceMeters(lat, lng, hotel.lat, hotel.lng);
    if (d > radius) {
        return { ok: false, reason: `This code works only inside ${name}. You are about ${Math.round(d)} m away.` };
    }
    return { ok: true, verifiedBy: 'gps', spotId: null, spotLabel: '', distanceMeters: Math.round(d) };
}

// ----- Promo creation rules -----

/**
 * Enforces admin rules for creating a hotel-only coupon.
 * @param {'ADMIN'|'RESTAURANT'} role
 */
export async function assertHotelPromoAllowed(role, offerBody) {
    if (!offerBody?.locationLock?.enabled) return;
    const settings = await assertHotelFeatureOn();
    const creators = settings.hotel.promoCreators;
    if (role === 'RESTAURANT' && creators === 'admin') {
        throw new ForbiddenError('Only the admin can create hotel-only promo codes');
    }
    if (role === 'ADMIN' && creators === 'merchant') {
        throw new ForbiddenError('Hotel-only promo codes are set to be created by merchants only (Merchant Program settings)');
    }
    const hotelId = offerBody.locationLock.restaurantId;
    if (role === 'RESTAURANT') {
        await assertKycApproved(hotelId, 'hotel-only promo codes');
        if (offerBody.discountType === 'percentage' && Number(offerBody.discountValue) > settings.hotel.maxMerchantDiscountPercent) {
            throw new ValidationError(`Discount cannot be more than ${settings.hotel.maxMerchantDiscountPercent}%`);
        }
    }
    const r = await FoodRestaurant.findById(hotelId).select('location').lean();
    if (!r) throw new NotFoundError('Hotel restaurant not found');
}
