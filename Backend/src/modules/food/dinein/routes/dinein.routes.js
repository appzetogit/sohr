import express from 'express';
import { sendResponse, sendError } from '../../../../utils/response.js';
import * as s from '../services/dinein.service.js';

const wrap = (fn, message = 'OK', code = 200) => async (req, res, next) => {
    try {
        return sendResponse(res, code, message, await fn(req));
    } catch (err) {
        return next(err);
    }
};
const html = (fn) => async (req, res, next) => {
    try {
        res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store');
        return res.send(await fn(req));
    } catch (err) {
        return next(err);
    }
};

/** Public, mounted at /v1/food/dinein. */
export const dineInPublicRouter = express.Router();
dineInPublicRouter.get('/restaurants/:restaurantId/config', wrap((req) => s.publicConfig(req.params.restaurantId)));
dineInPublicRouter.get('/bill/:orderId', html((req) => s.verifyBillHtml(req.params.orderId, req.query.c)));

/** Customer, mounted at /v1/food/user/dinein behind USER auth. */
export const dineInUserRouter = express.Router();
const uid = (req) => req.user?.userId;
dineInUserRouter.get('/tables', wrap((req) => s.listTablesForCustomer(req.query.restaurantId, { at: req.query.at, guests: req.query.guests })));
dineInUserRouter.get('/table-bookings', wrap((req) => s.listMyBookings(uid(req))));
dineInUserRouter.post('/table-bookings', wrap((req) => s.createBooking(uid(req), req.body), 'Table booked', 201));
dineInUserRouter.patch('/table-bookings/:id/cancel', wrap((req) => s.cancelMyBooking(uid(req), req.params.id), 'Booking cancelled'));

/** Restaurant, mounted at /v1/food/restaurant/dinein behind auth. */
export const dineInRestaurantRouter = express.Router();
dineInRestaurantRouter.use((req, res, next) =>
    req.user?.role === 'RESTAURANT' ? next() : sendError(res, 403, 'Restaurant access required')
);
const rid = (req) => req.user?.userId;
dineInRestaurantRouter.get('/settings', wrap((req) => s.getSettings(rid(req))));
dineInRestaurantRouter.put('/settings', wrap((req) => s.updateSettings(rid(req), req.body), 'Settings saved'));
dineInRestaurantRouter.get('/tables', wrap((req) => s.listTables(rid(req))));
dineInRestaurantRouter.post('/tables', wrap((req) => s.createTable(rid(req), req.body), 'Table added', 201));
dineInRestaurantRouter.patch('/tables/:id', wrap((req) => s.updateTable(rid(req), req.params.id, req.body), 'Table saved'));
dineInRestaurantRouter.delete('/tables/:id', wrap((req) => s.deleteTable(rid(req), req.params.id), 'Table deleted'));
dineInRestaurantRouter.get('/table-bookings', wrap((req) => s.listBookingsForRestaurant(rid(req), { date: req.query.date })));
dineInRestaurantRouter.patch('/table-bookings/:id', wrap((req) => s.updateBookingForRestaurant(rid(req), req.params.id, req.body), 'Booking updated'));
