import { FoodMerchantProgramSettings } from '../models/merchantProgramSettings.model.js';
import { ValidationError } from '../../../../core/auth/errors.js';

/** Defaults used when no settings document exists, or an older one lacks a field. */
export const MERCHANT_PROGRAM_DEFAULTS = Object.freeze({
    hotel: {
        enabled: true,
        verificationMode: 'qr',
        defaultRadiusMeters: 100,
        maxGpsAccuracyMeters: 100,
        sessionHours: 3,
        inHotelDeliveryBy: 'hotel_staff',
        freeDeliveryFundedBy: 'platform',
        freeDeliveryPlatformSharePercent: 50,
        promoCreators: 'both',
        maxMerchantDiscountPercent: 50
    },
    kyc: {
        requiredFor: 'features_only',
        requireOwnerPan: true,
        requireOwnerAadhaar: true,
        requireBusinessProof: true,
        allowedBusinessProofs: ['MSME', 'HOTEL_AGREEMENT'],
        agreementExpiryAction: 'lock',
        reminderDays: [15, 3]
    },
    selfOrder: {
        enabled: true,
        commissionMode: 'platform_cut',
        commissionPercent: 10,
        allowedPaymentModes: ['cash', 'upi', 'room_bill']
    }
});

const SECTIONS = ['hotel', 'kyc', 'selfOrder'];

function withDefaults(doc) {
    const out = {};
    for (const section of SECTIONS) {
        out[section] = { ...MERCHANT_PROGRAM_DEFAULTS[section], ...(doc?.[section] || {}) };
    }
    out._id = doc?._id || null;
    out.updatedAt = doc?.updatedAt || null;
    return out;
}

// Settings are read on every priced cart; a short cache keeps that off the database.
let cache = null;
let cacheAt = 0;
const CACHE_MS = 30 * 1000;

export async function getMerchantProgramSettings({ fresh = false } = {}) {
    if (!fresh && cache && Date.now() - cacheAt < CACHE_MS) return cache;
    const doc = await FoodMerchantProgramSettings.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();
    cache = withDefaults(doc);
    cacheAt = Date.now();
    return cache;
}

const ENUMS = {
    'hotel.verificationMode': ['qr', 'gps', 'qr_or_gps'],
    'hotel.inHotelDeliveryBy': ['hotel_staff', 'rider'],
    'hotel.freeDeliveryFundedBy': ['platform', 'restaurant', 'split'],
    'hotel.promoCreators': ['merchant', 'admin', 'both'],
    'kyc.requiredFor': ['features_only', 'go_live'],
    'kyc.agreementExpiryAction': ['lock', 'remind_only'],
    'selfOrder.commissionMode': ['platform_cut', 'merchant_earns']
};
const NUMBERS = {
    'hotel.defaultRadiusMeters': [10, 2000],
    'hotel.maxGpsAccuracyMeters': [5, 1000],
    'hotel.sessionHours': [1, 48],
    'hotel.freeDeliveryPlatformSharePercent': [0, 100],
    'hotel.maxMerchantDiscountPercent': [0, 100],
    'selfOrder.commissionPercent': [0, 100]
};
const BOOLEANS = [
    'hotel.enabled',
    'kyc.requireOwnerPan',
    'kyc.requireOwnerAadhaar',
    'kyc.requireBusinessProof',
    'selfOrder.enabled'
];
const LABELS = {
    'hotel.defaultRadiusMeters': 'Hotel radius (meters)',
    'hotel.maxGpsAccuracyMeters': 'GPS accuracy limit (meters)',
    'hotel.sessionHours': 'QR session length (hours)',
    'hotel.freeDeliveryPlatformSharePercent': 'Platform share of free delivery (%)',
    'hotel.maxMerchantDiscountPercent': 'Max merchant discount (%)',
    'selfOrder.commissionPercent': 'Self-order commission (%)'
};

/** Validates a partial update and returns a flat $set for the settings document. */
export function buildMerchantProgramSettingsUpdate(body = {}) {
    const $set = {};
    const read = (path) => {
        const [section, key] = path.split('.');
        return body?.[section]?.[key];
    };

    for (const [path, allowed] of Object.entries(ENUMS)) {
        const v = read(path);
        if (v === undefined) continue;
        if (!allowed.includes(String(v))) throw new ValidationError(`Invalid value for ${path}`);
        $set[path] = String(v);
    }
    for (const [path, [min, max]] of Object.entries(NUMBERS)) {
        const v = read(path);
        if (v === undefined || v === '') continue;
        const n = Number(v);
        if (!Number.isFinite(n) || n < min || n > max) {
            throw new ValidationError(`${LABELS[path] || path} must be between ${min} and ${max}`);
        }
        $set[path] = n;
    }
    for (const path of BOOLEANS) {
        const v = read(path);
        if (v === undefined) continue;
        $set[path] = v === true || v === 'true';
    }

    const proofs = read('kyc.allowedBusinessProofs');
    if (proofs !== undefined) {
        const list = [...new Set((Array.isArray(proofs) ? proofs : []).map(String))];
        if (!list.length || list.some((p) => !['MSME', 'HOTEL_AGREEMENT'].includes(p))) {
            throw new ValidationError('Choose at least one business proof: MSME and/or HOTEL_AGREEMENT');
        }
        $set['kyc.allowedBusinessProofs'] = list;
    }
    const days = read('kyc.reminderDays');
    if (days !== undefined) {
        const list = [...new Set((Array.isArray(days) ? days : String(days).split(','))
            .map((d) => Number(String(d).trim()))
            .filter((d) => Number.isInteger(d) && d > 0 && d <= 365))]
            .sort((a, b) => b - a);
        $set['kyc.reminderDays'] = list;
    }
    const modes = read('selfOrder.allowedPaymentModes');
    if (modes !== undefined) {
        const list = [...new Set((Array.isArray(modes) ? modes : []).map(String))];
        if (!list.length || list.some((m) => !['cash', 'upi', 'room_bill'].includes(m))) {
            throw new ValidationError('Choose at least one self-order payment mode: cash, upi, room_bill');
        }
        $set['selfOrder.allowedPaymentModes'] = list;
    }
    return $set;
}

export async function upsertMerchantProgramSettings(body = {}) {
    const $set = buildMerchantProgramSettingsUpdate(body);
    const existing = await FoodMerchantProgramSettings.findOne({ isActive: true }).sort({ createdAt: -1 });
    if (existing) {
        if (Object.keys($set).length) {
            await FoodMerchantProgramSettings.updateOne({ _id: existing._id }, { $set }, { runValidators: true });
        }
    } else {
        const doc = new FoodMerchantProgramSettings({ isActive: true });
        for (const [path, value] of Object.entries($set)) doc.set(path, value);
        await doc.save();
    }
    cache = null;
    return getMerchantProgramSettings({ fresh: true });
}
