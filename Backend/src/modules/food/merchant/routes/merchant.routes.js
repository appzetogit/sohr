import express from 'express';
import { upload } from '../../../../middleware/upload.js';
import { sendError } from '../../../../utils/response.js';
import * as c from '../controllers/merchant.controller.js';

/**
 * Merchant app routes. Mounted at /v1/food/restaurant/merchant behind authMiddleware.
 */
export const merchantRestaurantRouter = express.Router();

merchantRestaurantRouter.use((req, res, next) => {
    if (req.user?.role !== 'RESTAURANT') return sendError(res, 403, 'Restaurant access required');
    return next();
});

merchantRestaurantRouter.get('/program', c.getMyProgram);

merchantRestaurantRouter.get('/kyc', c.getMyKyc);
merchantRestaurantRouter.put('/kyc', c.saveMyKyc);
merchantRestaurantRouter.post('/kyc/documents/:docType', upload.single('file'), c.uploadMyKycDocument);
merchantRestaurantRouter.get('/kyc/documents/:docType', c.viewMyKycDocument);
merchantRestaurantRouter.post('/kyc/submit', c.submitMyKyc);

merchantRestaurantRouter.get('/hotel-spots', c.listSpots);
merchantRestaurantRouter.post('/hotel-spots', c.createSpots);
merchantRestaurantRouter.patch('/hotel-spots/:id', c.updateSpot);
merchantRestaurantRouter.post('/hotel-spots/:id/rotate', c.rotateSpotQr);
merchantRestaurantRouter.delete('/hotel-spots/:id', c.deleteSpot);

merchantRestaurantRouter.get('/self-orders/config', c.getSelfOrderConfig);
merchantRestaurantRouter.get('/self-orders', c.listSelfOrders);
merchantRestaurantRouter.post('/self-orders', c.createSelfOrder);

/**
 * Admin routes. Mounted inside the admin router (already admin-only, with section
 * permissions resolved by path: /merchant-* -> restaurant_management,
 * /referral-earnings -> referral_rewards).
 */
export const merchantAdminRouter = express.Router();

merchantAdminRouter.get('/merchant-program/settings', c.adminGetProgramSettings);
merchantAdminRouter.put('/merchant-program/settings', c.adminSaveProgramSettings);
merchantAdminRouter.get('/merchant-kyc', c.adminListKyc);
merchantAdminRouter.get('/merchant-kyc/:restaurantId', c.adminGetKyc);
merchantAdminRouter.get('/merchant-kyc/:restaurantId/documents/:docType', c.adminViewKycDocument);
merchantAdminRouter.post('/merchant-kyc/:restaurantId/decision', c.adminDecideKyc);
merchantAdminRouter.get('/referral-earnings', c.adminListReferralEarnings);

/** Customer app routes. Mounted inside the user router (USER role). */
export const merchantUserRouter = express.Router();

merchantUserRouter.post('/hotel/session', c.startHotelSession);
merchantUserRouter.get('/referrals/earnings', c.getMyReferralEarnings);
