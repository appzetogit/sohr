import mongoose from 'mongoose';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { ValidationError, NotFoundError, ForbiddenError } from '../../../../core/auth/errors.js';
import { savePrivateFile } from '../../../../services/privateStorage.service.js';
import { getMerchantProgramSettings } from './programSettings.service.js';
import { logger } from '../../../../utils/logger.js';

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const UDYAM_RE = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/;
const DOC_FIELDS = {
    pan: 'ownerPanFile',
    aadhaar: 'ownerAadhaarFile',
    msme: 'msmeFile',
    agreement: 'agreementFile'
};

const EMPTY_KYC = {
    ownerName: '',
    ownerPanNumber: '',
    ownerPanFile: '',
    ownerAadhaarLast4: '',
    ownerAadhaarFile: '',
    businessProofType: '',
    msmeUdyamNumber: '',
    msmeFile: '',
    agreementFile: '',
    agreementValidTill: null,
    status: 'not_submitted',
    rejectionReason: '',
    submittedAt: null,
    reviewedAt: null
};

/** KYC as shown to clients: file keys become booleans so storage paths never leak. */
export function presentKyc(kyc = {}) {
    const k = { ...EMPTY_KYC, ...(kyc || {}) };
    return {
        ownerName: k.ownerName,
        ownerPanNumber: k.ownerPanNumber,
        ownerAadhaarLast4: k.ownerAadhaarLast4,
        businessProofType: k.businessProofType,
        msmeUdyamNumber: k.msmeUdyamNumber,
        agreementValidTill: k.agreementValidTill,
        documents: {
            pan: Boolean(k.ownerPanFile),
            aadhaar: Boolean(k.ownerAadhaarFile),
            msme: Boolean(k.msmeFile),
            agreement: Boolean(k.agreementFile)
        },
        status: k.status,
        rejectionReason: k.rejectionReason,
        submittedAt: k.submittedAt,
        reviewedAt: k.reviewedAt
    };
}

/** What the merchant must still provide, given the admin's current requirements. */
function missingRequirements(kyc, settings) {
    const req = settings.kyc;
    const k = { ...EMPTY_KYC, ...(kyc || {}) };
    const missing = [];
    if (!k.ownerName) missing.push('Owner name');
    if (req.requireOwnerPan) {
        if (!PAN_RE.test(k.ownerPanNumber || '')) missing.push('Owner PAN number');
        if (!k.ownerPanFile) missing.push('Owner PAN card photo');
    }
    if (req.requireOwnerAadhaar) {
        if (!/^\d{4}$/.test(k.ownerAadhaarLast4 || '')) missing.push('Last 4 digits of owner Aadhaar');
        if (!k.ownerAadhaarFile) missing.push('Masked Aadhaar photo');
    }
    if (req.requireBusinessProof) {
        if (!req.allowedBusinessProofs.includes(k.businessProofType)) {
            missing.push(`Business proof (${req.allowedBusinessProofs.join(' or ')})`);
        } else if (k.businessProofType === 'MSME') {
            if (!UDYAM_RE.test(k.msmeUdyamNumber || '')) missing.push('Udyam registration number');
            if (!k.msmeFile) missing.push('MSME / Udyam certificate');
        } else if (k.businessProofType === 'HOTEL_AGREEMENT') {
            if (!k.agreementFile) missing.push('Hotel agreement document');
            if (!k.agreementValidTill) missing.push('Agreement valid-till date');
            else if (new Date(k.agreementValidTill).getTime() <= Date.now()) missing.push('A hotel agreement that has not expired');
        }
    }
    return missing;
}

async function loadRestaurant(restaurantId) {
    if (!mongoose.Types.ObjectId.isValid(String(restaurantId))) throw new NotFoundError('Restaurant not found');
    const r = await FoodRestaurant.findById(restaurantId).select('restaurantName ownerName ownerPhone kyc status').lean();
    if (!r) throw new NotFoundError('Restaurant not found');
    return r;
}

export async function getMyKyc(restaurantId) {
    const [r, settings] = await Promise.all([loadRestaurant(restaurantId), getMerchantProgramSettings()]);
    return {
        kyc: presentKyc(r.kyc),
        requirements: settings.kyc,
        missing: missingRequirements(r.kyc, settings)
    };
}

const EDITABLE_STATUSES = ['not_submitted', 'rejected', 'resubmit', 'submitted'];

/** Save text fields of the KYC draft. Changing anything after approval sends it back to review. */
export async function saveKycDraft(restaurantId, body = {}) {
    const r = await loadRestaurant(restaurantId);
    const status = r.kyc?.status || 'not_submitted';
    if (status === 'approved') {
        throw new ValidationError('Your verification is approved. Contact support to change verified details.');
    }
    if (!EDITABLE_STATUSES.includes(status)) throw new ValidationError('Verification cannot be edited now');

    const $set = {};
    if (body.ownerName !== undefined) $set['kyc.ownerName'] = String(body.ownerName).trim().slice(0, 100);
    if (body.ownerPanNumber !== undefined) {
        const pan = String(body.ownerPanNumber).trim().toUpperCase();
        if (pan && !PAN_RE.test(pan)) throw new ValidationError('Enter a valid PAN, e.g. ABCDE1234F');
        $set['kyc.ownerPanNumber'] = pan;
    }
    if (body.ownerAadhaarLast4 !== undefined) {
        const last4 = String(body.ownerAadhaarLast4).trim();
        // A full Aadhaar number must never reach the database.
        if (last4 && !/^\d{4}$/.test(last4)) throw new ValidationError('Enter only the LAST 4 digits of the Aadhaar number');
        $set['kyc.ownerAadhaarLast4'] = last4;
    }
    if (body.businessProofType !== undefined) {
        const t = String(body.businessProofType);
        if (!['MSME', 'HOTEL_AGREEMENT', ''].includes(t)) throw new ValidationError('Invalid business proof type');
        $set['kyc.businessProofType'] = t;
    }
    if (body.msmeUdyamNumber !== undefined) {
        const u = String(body.msmeUdyamNumber).trim().toUpperCase();
        if (u && !UDYAM_RE.test(u)) throw new ValidationError('Enter a valid Udyam number, e.g. UDYAM-MH-01-0001234');
        $set['kyc.msmeUdyamNumber'] = u;
    }
    if (body.agreementValidTill !== undefined) {
        const d = body.agreementValidTill ? new Date(body.agreementValidTill) : null;
        if (d && Number.isNaN(d.getTime())) throw new ValidationError('Invalid agreement valid-till date');
        $set['kyc.agreementValidTill'] = d;
        $set['kyc.expiryRemindersSent'] = [];
    }
    if (status === 'submitted' && Object.keys($set).length) $set['kyc.status'] = 'not_submitted';
    if (Object.keys($set).length) await FoodRestaurant.updateOne({ _id: r._id }, { $set });
    return getMyKyc(restaurantId);
}

export async function uploadKycDocument(restaurantId, docType, file) {
    const field = DOC_FIELDS[docType];
    if (!field) throw new ValidationError('Document type must be pan, aadhaar, msme or agreement');
    if (!file?.buffer) throw new ValidationError('File is required');
    const r = await loadRestaurant(restaurantId);
    if (r.kyc?.status === 'approved') {
        throw new ValidationError('Your verification is approved. Contact support to change verified documents.');
    }
    const key = await savePrivateFile(file.buffer, `kyc/${String(r._id)}`);
    const $set = { [`kyc.${field}`]: key };
    if (r.kyc?.status === 'submitted') $set['kyc.status'] = 'not_submitted';
    await FoodRestaurant.updateOne({ _id: r._id }, { $set });
    return getMyKyc(restaurantId);
}

export async function submitKyc(restaurantId) {
    const [r, settings] = await Promise.all([loadRestaurant(restaurantId), getMerchantProgramSettings()]);
    const status = r.kyc?.status || 'not_submitted';
    if (status === 'approved') throw new ValidationError('Verification is already approved');
    if (status === 'submitted') throw new ValidationError('Verification is already under review');
    const missing = missingRequirements(r.kyc, settings);
    if (missing.length) throw new ValidationError(`Please complete: ${missing.join(', ')}`);

    await FoodRestaurant.updateOne(
        { _id: r._id },
        { $set: { 'kyc.status': 'submitted', 'kyc.submittedAt': new Date(), 'kyc.rejectionReason': '' } }
    );
    return getMyKyc(restaurantId);
}

/** Storage key for a document, for the authenticated file routes. */
export async function getKycDocumentKey(restaurantId, docType) {
    const field = DOC_FIELDS[docType];
    if (!field) throw new NotFoundError('Document not found');
    const r = await FoodRestaurant.findById(restaurantId).select(`kyc.${field}`).lean();
    const key = r?.kyc?.[field];
    if (!key) throw new NotFoundError('Document not found');
    return key;
}

// ----- Admin -----

export async function listKycForAdmin(query = {}) {
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), 100);
    const filter = {};
    const status = String(query.status || 'submitted');
    if (status !== 'all') filter['kyc.status'] = status;
    if (query.search) {
        const rx = new RegExp(String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        filter.$or = [{ restaurantName: rx }, { ownerName: rx }, { ownerPhone: rx }, { 'kyc.ownerName': rx }];
    }
    const [docs, total] = await Promise.all([
        FoodRestaurant.find(filter)
            .select('restaurantName ownerName ownerPhone city area profileImage kyc status')
            .sort({ 'kyc.submittedAt': -1, updatedAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
        FoodRestaurant.countDocuments(filter)
    ]);
    return {
        items: docs.map((d) => ({
            restaurantId: String(d._id),
            restaurantName: d.restaurantName,
            ownerName: d.ownerName,
            ownerPhone: d.ownerPhone,
            city: d.city || d.area || '',
            profileImage: d.profileImage || '',
            restaurantStatus: d.status,
            kyc: presentKyc(d.kyc)
        })),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    };
}

export async function getKycForAdmin(restaurantId) {
    const [r, settings] = await Promise.all([loadRestaurant(restaurantId), getMerchantProgramSettings()]);
    return {
        restaurantId: String(r._id),
        restaurantName: r.restaurantName,
        ownerName: r.ownerName,
        ownerPhone: r.ownerPhone,
        kyc: presentKyc(r.kyc),
        missing: missingRequirements(r.kyc, settings)
    };
}

export async function decideKyc(restaurantId, { decision, reason } = {}, adminId) {
    if (!['approve', 'reject', 'resubmit'].includes(decision)) {
        throw new ValidationError('Decision must be approve, reject or resubmit');
    }
    const r = await loadRestaurant(restaurantId);
    const text = String(reason || '').trim().slice(0, 500);
    if (decision !== 'approve' && !text) throw new ValidationError('Please give a reason for the merchant');

    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'resubmit';
    await FoodRestaurant.updateOne(
        { _id: r._id },
        {
            $set: {
                'kyc.status': status,
                'kyc.rejectionReason': decision === 'approve' ? '' : text,
                'kyc.reviewedAt': new Date(),
                'kyc.reviewedBy': mongoose.Types.ObjectId.isValid(String(adminId)) ? adminId : null,
                'kyc.expiryRemindersSent': []
            }
        }
    );

    try {
        const { notifyOwnerSafely } = await import('../../orders/services/order.helpers.js');
        const copy = {
            approved: ['Verification approved ✅', 'Your business verification is approved. Hotel promos and guest ordering are now unlocked.'],
            rejected: ['Verification rejected', `Your business verification was rejected: ${text}`],
            resubmit: ['Please update your verification', `Please re-upload your verification details: ${text}`]
        }[status];
        void notifyOwnerSafely(
            { ownerType: 'RESTAURANT', ownerId: String(r._id) },
            { title: copy[0], body: copy[1], data: { type: 'merchant_kyc_update', status } }
        );
    } catch (e) {
        logger.warn(`KYC decision notification failed: ${e?.message || e}`);
    }
    return getKycForAdmin(restaurantId);
}

// ----- Gates -----

export function isKycApproved(restaurantLike) {
    return restaurantLike?.kyc?.status === 'approved';
}

/** Throws unless the restaurant's KYC is approved. For hotel promos and self-ordering. */
export async function assertKycApproved(restaurantId, featureLabel = 'this feature') {
    const r = await FoodRestaurant.findById(restaurantId).select('kyc.status').lean();
    if (!isKycApproved(r)) {
        throw new ForbiddenError(`Complete business verification (KYC) to use ${featureLabel}.`);
    }
}

/**
 * For customer ordering: when admin set KYC as required to go live, an unverified
 * restaurant cannot take orders. Returns a message, or null when ordering is allowed.
 */
export async function goLiveBlockReason(restaurantLike) {
    const settings = await getMerchantProgramSettings();
    if (settings.kyc.requiredFor !== 'go_live') return null;
    let status = restaurantLike?.kyc?.status;
    if (status === undefined && restaurantLike?._id) {
        const r = await FoodRestaurant.findById(restaurantLike._id).select('kyc.status').lean();
        status = r?.kyc?.status;
    }
    return status === 'approved' ? null : 'This restaurant is completing verification and is not taking orders yet.';
}

// ----- Agreement expiry (daily job) -----

export async function runAgreementExpiryCheck(now = new Date()) {
    const settings = await getMerchantProgramSettings({ fresh: true });
    const reminderDays = [...(settings.kyc.reminderDays || [])].sort((a, b) => b - a);
    const { notifyOwnerSafely } = await import('../../orders/services/order.helpers.js');

    const docs = await FoodRestaurant.find({
        'kyc.status': 'approved',
        'kyc.businessProofType': 'HOTEL_AGREEMENT',
        'kyc.agreementValidTill': { $ne: null }
    })
        .select('restaurantName kyc.agreementValidTill kyc.expiryRemindersSent')
        .lean();

    let locked = 0;
    let reminded = 0;
    for (const d of docs) {
        const till = new Date(d.kyc.agreementValidTill);
        const daysLeft = Math.ceil((till.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
        if (daysLeft <= 0) {
            if (settings.kyc.agreementExpiryAction === 'lock') {
                await FoodRestaurant.updateOne(
                    { _id: d._id },
                    { $set: { 'kyc.status': 'resubmit', 'kyc.rejectionReason': 'Hotel agreement expired. Upload the renewed agreement.' } }
                );
                locked += 1;
                void notifyOwnerSafely(
                    { ownerType: 'RESTAURANT', ownerId: String(d._id) },
                    {
                        title: 'Hotel agreement expired',
                        body: 'Upload your renewed hotel agreement to keep hotel promos and guest ordering on.',
                        data: { type: 'merchant_kyc_update', status: 'resubmit' }
                    }
                );
            }
            continue;
        }
        const sent = new Set(d.kyc.expiryRemindersSent || []);
        const due = reminderDays.find((day) => daysLeft <= day && !sent.has(day));
        if (due === undefined) continue;
        await FoodRestaurant.updateOne({ _id: d._id }, { $addToSet: { 'kyc.expiryRemindersSent': due } });
        reminded += 1;
        void notifyOwnerSafely(
            { ownerType: 'RESTAURANT', ownerId: String(d._id) },
            {
                title: 'Hotel agreement expiring soon',
                body: `Your hotel agreement expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. Upload the renewed agreement in time.`,
                data: { type: 'merchant_kyc_expiry_reminder', daysLeft: String(daysLeft) }
            }
        );
    }
    if (locked || reminded) logger.info(`[KYC expiry] locked=${locked} reminded=${reminded}`);
    return { locked, reminded };
}
