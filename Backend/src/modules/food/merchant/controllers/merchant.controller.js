import { sendResponse } from '../../../../utils/response.js';
import { sendPrivateFile } from '../../../../services/privateStorage.service.js';
import * as kycService from '../services/kyc.service.js';
import * as hotelService from '../services/hotel.service.js';
import * as selfOrderService from '../services/selfOrder.service.js';
import { getMerchantProgramSettings, upsertMerchantProgramSettings } from '../services/programSettings.service.js';
import * as referralCommission from '../../user/services/referralCommission.service.js';

const wrap = (fn) => async (req, res, next) => {
    try {
        await fn(req, res, next);
    } catch (e) {
        next(e);
    }
};

const restaurantId = (req) => String(req.user?.userId || '');

// ----- Merchant (restaurant app) -----

/** Everything the merchant app needs to decide which screens to show. */
export const getMyProgram = wrap(async (req, res) => {
    const [settings, kyc, selfOrder] = await Promise.all([
        getMerchantProgramSettings(),
        kycService.getMyKyc(restaurantId(req)),
        selfOrderService.getSelfOrderConfig(restaurantId(req))
    ]);
    return sendResponse(res, 200, 'Merchant program fetched', {
        hotel: {
            enabled: settings.hotel.enabled,
            verificationMode: settings.hotel.verificationMode,
            defaultRadiusMeters: settings.hotel.defaultRadiusMeters,
            inHotelDeliveryBy: settings.hotel.inHotelDeliveryBy,
            merchantCanCreatePromos: settings.hotel.promoCreators !== 'admin',
            maxMerchantDiscountPercent: settings.hotel.maxMerchantDiscountPercent
        },
        kyc,
        selfOrder
    });
});

export const getMyKyc = wrap(async (req, res) =>
    sendResponse(res, 200, 'Verification fetched', await kycService.getMyKyc(restaurantId(req)))
);
export const saveMyKyc = wrap(async (req, res) =>
    sendResponse(res, 200, 'Verification saved', await kycService.saveKycDraft(restaurantId(req), req.body || {}))
);
export const uploadMyKycDocument = wrap(async (req, res) =>
    sendResponse(
        res,
        200,
        'Document uploaded',
        await kycService.uploadKycDocument(restaurantId(req), req.params.docType, req.file)
    )
);
export const submitMyKyc = wrap(async (req, res) =>
    sendResponse(res, 200, 'Verification submitted for review', await kycService.submitKyc(restaurantId(req)))
);
export const viewMyKycDocument = wrap(async (req, res) => {
    const key = await kycService.getKycDocumentKey(restaurantId(req), req.params.docType);
    await sendPrivateFile(res, key, req.params.docType);
});

export const listSpots = wrap(async (req, res) =>
    sendResponse(res, 200, 'Rooms & tables fetched', { spots: await hotelService.listSpots(restaurantId(req)) })
);
export const createSpots = wrap(async (req, res) =>
    sendResponse(res, 201, 'Rooms & tables added', await hotelService.createSpots(restaurantId(req), req.body || {}))
);
export const updateSpot = wrap(async (req, res) =>
    sendResponse(res, 200, 'Room/table updated', {
        spots: await hotelService.updateSpot(restaurantId(req), req.params.id, req.body || {})
    })
);
export const rotateSpotQr = wrap(async (req, res) =>
    sendResponse(res, 200, 'New QR generated. Print it again; the old one no longer works.', {
        spots: await hotelService.rotateSpotQr(restaurantId(req), req.params.id)
    })
);
export const deleteSpot = wrap(async (req, res) =>
    sendResponse(res, 200, 'Room/table removed', { spots: await hotelService.deleteSpot(restaurantId(req), req.params.id) })
);

export const getSelfOrderConfig = wrap(async (req, res) =>
    sendResponse(res, 200, 'Guest ordering settings fetched', await selfOrderService.getSelfOrderConfig(restaurantId(req)))
);
export const listSelfOrders = wrap(async (req, res) =>
    sendResponse(res, 200, 'Guest orders fetched', await selfOrderService.listSelfOrders(restaurantId(req), req.query))
);
export const createSelfOrder = wrap(async (req, res) =>
    sendResponse(res, 201, 'Guest order placed', { order: await selfOrderService.createSelfOrder(restaurantId(req), req.body || {}) })
);

// ----- Customer app -----

export const startHotelSession = wrap(async (req, res) =>
    sendResponse(res, 200, 'You are ordering inside the hotel', await hotelService.startHotelSession(req.user?.userId, req.body || {}))
);
export const getMyReferralEarnings = wrap(async (req, res) =>
    sendResponse(res, 200, 'Referral earnings fetched', await referralCommission.getMyReferralEarnings(req.user?.userId, req.query))
);

// ----- Admin -----

export const adminGetProgramSettings = wrap(async (_req, res) =>
    sendResponse(res, 200, 'Merchant program settings fetched', { settings: await getMerchantProgramSettings({ fresh: true }) })
);
export const adminSaveProgramSettings = wrap(async (req, res) =>
    sendResponse(res, 200, 'Merchant program settings saved', { settings: await upsertMerchantProgramSettings(req.body || {}) })
);
export const adminListKyc = wrap(async (req, res) =>
    sendResponse(res, 200, 'Merchant verifications fetched', await kycService.listKycForAdmin(req.query))
);
export const adminGetKyc = wrap(async (req, res) =>
    sendResponse(res, 200, 'Merchant verification fetched', await kycService.getKycForAdmin(req.params.restaurantId))
);
export const adminViewKycDocument = wrap(async (req, res) => {
    const key = await kycService.getKycDocumentKey(req.params.restaurantId, req.params.docType);
    await sendPrivateFile(res, key, `${req.params.restaurantId}-${req.params.docType}`);
});
export const adminDecideKyc = wrap(async (req, res) =>
    sendResponse(
        res,
        200,
        'Decision saved',
        await kycService.decideKyc(req.params.restaurantId, req.body || {}, req.user?.userId)
    )
);
export const adminListReferralEarnings = wrap(async (req, res) =>
    sendResponse(res, 200, 'Referral earnings fetched', await referralCommission.listReferralEarningsAdmin(req.query))
);
