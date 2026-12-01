import express from 'express';
import { sendResponse } from '../../../../utils/response.js';
import * as dineInService from '../../dinein/services/dinein.service.js';
import {
    calculateOrderController,
    createOrderController,
    verifyPaymentController,
    abandonOnlinePaymentController,
    listOrdersUserController,
    getOrderPaymentsUserController,
    getOrderByIdUserController,
    cancelOrderController,
    submitOrderRatingsController,
    getOrderDropOtpUserController,
    updateOrderInstructionsController,
    getOrderRouteUserController
} from '../controllers/order.controller.js';

const dineIn = {
    collectController: async (req, res, next) => {
        try {
            return sendResponse(res, 200, 'Order collected', await dineInService.collectOrder(req.user?.userId, req.params.orderId));
        } catch (err) {
            return next(err);
        }
    },
    payController: async (req, res, next) => {
        try {
            return sendResponse(res, 200, 'Payment started', await dineInService.payOrder(req.user?.userId, req.params.orderId, req.body));
        } catch (err) {
            return next(err);
        }
    },
    invoiceController: async (req, res, next) => {
        try {
            res.set('Content-Type', 'text/html; charset=utf-8');
            return res.send(await dineInService.invoiceHtml(req.user?.userId, req.params.orderId));
        } catch (err) {
            return next(err);
        }
    }
};

const router = express.Router();

router.post('/calculate', calculateOrderController);
router.post('/', createOrderController);
router.post('/verify-payment', verifyPaymentController);
router.delete('/:orderId/pending-payment', abandonOnlinePaymentController);
router.get('/', listOrdersUserController);
router.get('/:orderId/payments', getOrderPaymentsUserController);
router.get('/:orderId/drop-otp', getOrderDropOtpUserController);
// Inside the restaurant: slide to collect, pay at the end, and the GST bill.
router.post('/:orderId/collect', dineIn.collectController);
router.post('/:orderId/pay', dineIn.payController);
router.get('/:orderId/invoice.html', dineIn.invoiceController);
// Live route from the rider's current position to their next stop, for the tracking map.
router.get('/:orderId/route', getOrderRouteUserController);
router.get('/:orderId', getOrderByIdUserController);
router.patch('/:orderId/cancel', cancelOrderController);
router.patch('/:orderId/ratings', submitOrderRatingsController);
router.patch('/:orderId/instructions', updateOrderInstructionsController);

export default router;
