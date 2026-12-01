import mongoose from 'mongoose';
import { FoodOrder, FoodSettings } from '../models/order.model.js';
// import { paymentSnapshotFromOrder } from './foodOrderPayment.service.js';
import { logger } from '../../../../utils/logger.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { FoodItem } from '../../admin/models/food.model.js';
import { resolveMapsLink } from '../../shared/mapsLink.util.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodDeliveryPartner } from '../../delivery/models/deliveryPartner.model.js';
import { FoodZone } from '../../admin/models/zone.model.js';
import { ValidationError, ForbiddenError, NotFoundError } from '../../../../core/auth/errors.js';
import { buildPaginationOptions, buildPaginatedResult } from '../../../../utils/helpers.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOfferUsage } from '../../admin/models/offerUsage.model.js';
import { FoodDeliveryCommissionRule } from '../../admin/models/deliveryCommissionRule.model.js';
import { FoodRestaurantCommission } from '../../admin/models/restaurantCommission.model.js';
import { FoodBusinessSettings } from '../../admin/models/businessSettings.model.js';
import { FoodTransaction } from '../models/foodTransaction.model.js';
import { FoodSupportTicket } from '../../user/models/supportTicket.model.js';
import { config } from '../../../../config/env.js';
import {
    createCashfreeOrder,
    confirmCashfreeOrder,
    isCashfreeConfigured,
    initiateCashfreeRefund,
} from '../helpers/cashfree.helper.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { addOrderJob } from '../../../../queues/producers/order.producer.js';
import { fetchPolyline } from '../utils/googleMaps.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import * as foodTransactionService from './foodTransaction.service.js';
import { runPostDeliveryHooks, runRefundHooks } from './postDelivery.hooks.js';
import * as userWalletService from '../../user/services/userWallet.service.js';
import {
  calculateOrderPricing,
  calculateRiderEarning,
  getDeliveryDistanceKm,
  loadActiveFeeSettings,
  loadRestaurantForOrdering,
  assertRestaurantOpenForOrdering,
  restaurantAsAddress,
} from './order-pricing.service.js';
import { resolveDineInContext, markBookingSeated, markBookingCompleted } from '../../dinein/services/dinein.service.js';
import { normalizeDeliveryAddress } from '../../shared/geo.utils.js';
import * as dispatchService from './order-dispatch.service.js';
import * as deliveryService from './order-delivery.service.js';
import * as paymentService from './order-payment.service.js';
import { findOrCreateUserByPhone } from '../../../../core/users/user.service.js';
import {
  enqueueOrderEvent,
  notifyOwnersActionableAlert,
  haversineKm,
  generateFourDigitDeliveryOtp,
  sanitizeOrderForExternal,
  sanitizeOrderForDeliveryPartner,
  emitDeliveryDropOtpToUser,
  notifyOwnersSafely,
  notifyOwnerSafely,
  buildOrderIdentityFilter,
  toGeoPoint,
  pushStatusHistory,
  normalizeOrderForClient,
  applyAggregateRating,
  buildDeliverySocketPayload,
  notifyRestaurantNewOrder,
  canExposeOrderToRestaurant,
  isStatusAdvance,
  STATUS_PRIORITY,
} from './order.helpers.js';




const COMMISSION_CACHE_MS = 10 * 1000;
let commissionRulesCache = null;
let commissionRulesLoadedAt = 0;
const ORDER_ACCEPTANCE_WINDOW_SECONDS = 240;

function normalizeAcceptanceWindowSeconds(minutes) {
  const numeric = Number(minutes);
  if (!Number.isFinite(numeric)) return ORDER_ACCEPTANCE_WINDOW_SECONDS;
  const roundedMinutes = Math.round(numeric);
  if (roundedMinutes < 1 || roundedMinutes > 20) return ORDER_ACCEPTANCE_WINDOW_SECONDS;
  return roundedMinutes * 60;
}

async function getOrderAcceptanceWindowSeconds() {
  try {
    const settings = await FoodBusinessSettings.findOne()
      .select('orderAcceptanceTimeMinutes')
      .lean();
    return normalizeAcceptanceWindowSeconds(settings?.orderAcceptanceTimeMinutes);
  } catch (err) {
    logger.warn(`Failed to load order acceptance setting: ${err?.message || err}`);
    return ORDER_ACCEPTANCE_WINDOW_SECONDS;
  }
}

const PENDING_PAYMENT_TTL_MS = 30 * 60 * 1000;

function isAwaitingOnlinePaymentMethod(paymentMethod) {
  const method = String(paymentMethod || "").toLowerCase();
  return method === "razorpay" || method === "card";
}

async function incrementCouponUsageForOrder(order, userId) {
  const couponCode = order?.pricing?.couponCode
    ? String(order.pricing.couponCode).trim().toUpperCase()
    : "";
  if (!couponCode) return;
  // A stored code with no applied discount means the coupon was rejected at
  // pricing time — don't consume the user's/offer's usage allowance for it.
  if (!(Number(order?.pricing?.discount) > 0)) return;

  try {
    const offer = await FoodOffer.findOne({ couponCode }).lean();
    if (offer) {
      // Conditional increment so concurrent orders cannot push usedCount past usageLimit.
      const incrementResult = await FoodOffer.updateOne(
        {
          _id: offer._id,
          $or: [
            { usageLimit: { $in: [0, null] } },
            { usageLimit: { $exists: false } },
            { $expr: { $lt: [{ $ifNull: ["$usedCount", 0] }, "$usageLimit"] } },
          ],
        },
        { $inc: { usedCount: 1 } },
      );
      if (incrementResult.modifiedCount === 0 && Number(offer.usageLimit) > 0) {
        // Payment is already processed at this point, so honor the discount but flag the overflow.
        logger.warn(
          `Coupon ${couponCode} reached usage limit before increment for order ${order?._id}; discount honored.`,
        );
      }
      await FoodOfferUsage.updateOne(
        { offerId: offer._id, userId: toObjectId(userId, "User ID") },
        { $inc: { count: 1 }, $set: { lastUsedAt: new Date() } },
        { upsert: true },
      );
    }
  } catch (err) {
    logger.error(`Coupon usage update failed: ${err.message}`);
  }
}

async function deletePendingPaymentOrder(orderLike) {
  if (!orderLike?._id) return false;
  if (String(orderLike.orderStatus || "").toLowerCase() !== "pending_payment") return false;

  const payStatus = String(orderLike.payment?.status || "").toLowerCase();
  if (payStatus === "paid" || payStatus === "refunded") return false;

  await Promise.all([
    FoodSupportTicket.updateMany(
      { orderId: orderLike._id },
      { $set: { orderId: null } },
    ),
    FoodTransaction.deleteOne({
      $or: [
        { orderId: orderLike._id },
        { orderReadableId: String(orderLike._id.toString()) },
      ],
    }),
    FoodOrder.deleteOne({ _id: orderLike._id }),
  ]);
  return true;
}

let lastExpiredCleanupAt = 0;
const EXPIRE_CLEANUP_INTERVAL_MS = 60_000;

async function expireStalePendingPaymentOrders() {
  const now = Date.now();
  if (now - lastExpiredCleanupAt < EXPIRE_CLEANUP_INTERVAL_MS) return;
  lastExpiredCleanupAt = now;

  const cutoff = new Date(Date.now() - PENDING_PAYMENT_TTL_MS);
  const stale = await FoodOrder.find({
    orderStatus: "pending_payment",
    // 'failed' covers orders rejected by payment amount verification.
    "payment.status": { $in: ["created", "pending", "failed"] },
    createdAt: { $lte: cutoff },
  })
    .select("_id orderStatus payment")
    .lean();

  for (const doc of stale) {
    try {
      await deletePendingPaymentOrder(doc);
    } catch (err) {
      logger.warn(
        `expireStalePendingPaymentOrders cleanup failed for ${doc._id}: ${err?.message || err}`,
      );
    }
  }
}

function buildAcceptanceDeadline(date = new Date(), windowSeconds = ORDER_ACCEPTANCE_WINDOW_SECONDS) {
  const seconds = Number(windowSeconds);
  return new Date(date.getTime() + (Number.isFinite(seconds) && seconds > 0 ? seconds : ORDER_ACCEPTANCE_WINDOW_SECONDS) * 1000);
}

function buildCancellationRefundDescription(order, cancelledBy = 'system') {
  const orderReadableId = order?.order_id || order?._id;
  switch (String(cancelledBy || '').toLowerCase()) {
    case 'user':
      return `Refund for cancelled order #${orderReadableId}`;
    case 'restaurant':
      return `Refund for order #${orderReadableId} cancelled by restaurant`;
    case 'admin':
      return `Refund for order #${orderReadableId} cancelled by admin`;
    case 'auto_cancel':
    case 'timeout':
    case 'system':
      return `Refund for order #${orderReadableId} auto-cancelled by system`;
    default:
      return `Refund for cancelled order #${orderReadableId}`;
  }
}

async function applyCancellationRefund(order, { cancelledBy = 'system', refundAmount } = {}) {
  if (!order?.payment) {
    return { attempted: false, processed: false, reason: 'missing_payment' };
  }

  const paymentMethod = String(order.payment?.method || 'cash').toLowerCase();
  const paymentStatus = String(order.payment?.status || 'cod_pending').toLowerCase();
  const refundStatus = String(order.payment?.refund?.status || 'none').toLowerCase();
  const amount = Number(refundAmount ?? order?.pricing?.total ?? order?.payment?.amountDue ?? 0);

  if (!Number.isFinite(amount) || amount <= 0) {
    return { attempted: false, processed: false, reason: 'invalid_amount' };
  }

  if (paymentMethod === 'cash' || paymentMethod === 'cod') {
    return { attempted: false, processed: false, reason: 'cash_payment' };
  }

  if (paymentStatus === 'refunded' || refundStatus === 'processed') {
    return { attempted: false, processed: true, reason: 'already_refunded', method: paymentMethod };
  }

  if (paymentStatus !== 'paid') {
    return { attempted: false, processed: false, reason: `payment_status_${paymentStatus || 'unknown'}`, method: paymentMethod };
  }

  if (paymentMethod === 'razorpay') {
    // Field name predates Cashfree: payment.razorpay.orderId holds the Cashfree order id.
    const cfOrderId = String(order.payment?.razorpay?.orderId || '').trim();
    if (!cfOrderId) {
      order.payment.refund = {
        status: 'failed',
        amount,
      };
      return { attempted: true, processed: false, reason: 'missing_cashfree_order_id', method: paymentMethod };
    }

    const refundResult = await initiateCashfreeRefund(cfOrderId, amount, `refund_${order._id}`);
    if (refundResult.success) {
      order.payment.status = 'refunded';
      order.payment.refund = {
        status: 'processed',
        amount,
        refundId: refundResult.refundId,
        processedAt: new Date(),
      };
      return { attempted: true, processed: true, method: paymentMethod, refundId: refundResult.refundId };
    }

    order.payment.refund = {
      status: 'failed',
      amount,
    };
    return {
      attempted: true,
      processed: false,
      reason: refundResult.error || 'cashfree_refund_failed',
      method: paymentMethod,
    };
  }

  if (paymentMethod === 'wallet') {
    await userWalletService.refundWalletBalance(
      order.userId,
      amount,
      buildCancellationRefundDescription(order, cancelledBy),
      { orderId: order._id, cancelledBy }
    );
    order.payment.status = 'refunded';
    order.payment.refund = {
      status: 'processed',
      amount,
      processedAt: new Date(),
    };
    return { attempted: true, processed: true, method: paymentMethod };
  }

  return { attempted: false, processed: false, reason: `unsupported_method_${paymentMethod}`, method: paymentMethod };
}

async function expireUnacceptedOrders(filter = {}) {
  const now = new Date();
  const baseFilter = {
    orderStatus: { $in: ["created", "confirmed"] },
    acceptanceDeadlineAt: { $ne: null, $lte: now },
    ...filter,
  };

  const docs = await FoodOrder.find(baseFilter).select("_id orderStatus").lean();
  if (!docs.length) return 0;

  for (const doc of docs) {
    const from = String(doc.orderStatus || "created");
    const updated = await FoodOrder.findOneAndUpdate(
      {
        _id: doc._id,
        orderStatus: { $in: ["created", "confirmed"] },
        acceptanceDeadlineAt: { $ne: null, $lte: now },
      },
      {
        $set: {
          orderStatus: "cancelled_by_restaurant",
          note: "Not accepted by restaurant",
        },
        $push: {
          statusHistory: {
            at: now,
            byRole: "SYSTEM",
            from,
            to: "cancelled_by_restaurant",
            note: "Not accepted by restaurant",
          },
        },
      },
      { new: true },
    );

    if (!updated) continue;

    try {
      await applyCancellationRefund(updated, { cancelledBy: 'auto_cancel' });
      await updated.save();
    } catch (err) {
      logger.warn(`expireUnacceptedOrders refund failed for ${updated._id}: ${err?.message || err}`);
    }

    try {
      const io = getIO();
      if (io) {
        const payload = {
          orderMongoId: updated._id?.toString?.(),
          orderId: updated._id.toString(),
          orderStatus: updated.orderStatus,
          note: "Not accepted by restaurant",
          message: "Order was not accepted by restaurant in time.",
        };
        io.to(rooms.user(updated.userId)).emit("order_status_update", payload);
        io.to(rooms.restaurant(updated.restaurantId)).emit("order_status_update", payload);
      }
    } catch (err) {
      logger.warn(`expireUnacceptedOrders socket emit failed: ${err?.message || err}`);
    }
  }

  return docs.length;
}

export async function expireUnacceptedOrderById(orderMongoId) {
  if (!orderMongoId || !mongoose.Types.ObjectId.isValid(String(orderMongoId))) {
    return 0;
  }
  return expireUnacceptedOrders({ _id: new mongoose.Types.ObjectId(String(orderMongoId)) });
}

async function getActiveCommissionRules() {
  const now = Date.now();
  if (
    commissionRulesCache &&
    now - commissionRulesLoadedAt < COMMISSION_CACHE_MS
  ) {
    return commissionRulesCache;
  }
  const list = await FoodDeliveryCommissionRule.find({
    status: { $ne: false },
  }).lean();
  commissionRulesCache = list || [];
  commissionRulesLoadedAt = now;
  return commissionRulesCache;
}

// 🗑️ Moved to foodTransaction.service.js to centralize finance logic.


// Rider earnings use deliveryBoyBasePay / deliveryBoyPerKm from admin fee ranges (see order-pricing.service.js).

/** Append-only food_order_payments row; never blocks main flow on failure */
// 🗑️ Deprecated in favor of FoodTransaction system.

// ----- Settings -----
export async function getDispatchSettings() {
  return dispatchService.getDispatchSettings();
}

export async function updateDispatchSettings(dispatchMode, adminId) {
  return dispatchService.updateDispatchSettings(dispatchMode, adminId);
}

// ----- Calculate (validation + return pricing from payload) -----
export async function calculateOrder(userId, dto) {
  const at = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();
  return calculateOrderPricing(userId, dto, {
    at: Number.isNaN(at.getTime()) ? new Date() : at,
  });
}

// Helper to safely convert string to ObjectId or throw ValidationError (400)
function toObjectId(id, fieldName = 'ID') {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (typeof id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(id)) {
    throw new ValidationError(`Invalid ${fieldName} format`);
  }
  return new mongoose.Types.ObjectId(id);
}

// ----- Create order -----
export async function createOrder(userId, dto) {
  try {
    const restaurantId = toObjectId(dto.restaurantId, 'Restaurant ID');
    const restaurant = await loadRestaurantForOrdering(restaurantId);

    const orderAt = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();
    if (dto.scheduledAt && Number.isNaN(orderAt.getTime())) {
      throw new ValidationError('Invalid scheduled time');
    }
    assertRestaurantOpenForOrdering(restaurant, orderAt);

    // Self-service / dine-in: checks the customer is really at the restaurant and owns the table booking.
    const dineIn = await resolveDineInContext(userId, dto, restaurant);
    const inRestaurant = dineIn.serviceType !== "delivery";

    const settings = await getDispatchSettings();
    const dispatchMode = settings.dispatchMode;

    const deliveryAddress = inRestaurant
      ? restaurantAsAddress(restaurant, dineIn.tableLabel)
      : normalizeDeliveryAddress({
      label: dto.address?.label || "Home",
      name: dto.address?.name || dto.address?.fullName || dto.customerName || "",
      fullName: dto.address?.fullName || dto.address?.name || dto.customerName || "",
      street: dto.address?.street || "",
      additionalDetails: dto.address?.additionalDetails || "",
      city: dto.address?.city || "",
      state: dto.address?.state || "",
      zipCode: dto.address?.zipCode || "",
      phone: dto.address?.phone || "",
      ...(dto.address || {}),
    });

    // Inside the restaurant the customer pays after collecting / eating, so the order starts as
    // pay-later (same as cash) and is settled through /orders/:id/pay or at the counter.
    const paymentMethod = inRestaurant
      ? "cash"
      : dto.paymentMethod === "card" ? "razorpay" : dto.paymentMethod;
    // COD was hard-disabled here. It is back on by default and kept behind a switch
    // so it can be turned off again without a deploy — everything downstream already
    // supports it (payment.status 'cod_pending' is the schema default, the restaurant
    // order-list filter and canExposeOrderToRestaurant both include 'cash', and rider
    // cash collection, deposits and cashInHand are all live).
    if (!inRestaurant && paymentMethod === "cash" && String(process.env.COD_ENABLED || "true") !== "true") {
      throw new ValidationError("Cash on Delivery is no longer available. Please pay online.");
    }
    const isCash = paymentMethod === "cash";
    const isWallet = paymentMethod === "wallet";

    const pricingResult = await calculateOrderPricing(
      userId,
      {
        restaurantId: String(restaurantId),
        items: dto.items || [],
        deliveryAddress,
        couponCode: dto.pricing?.couponCode || undefined,
        deliveryMode: dto.deliveryMode || "basic",
        hotelSessionToken: dto.hotelSessionToken,
        deviceLocation: dto.deviceLocation,
        serviceType: dineIn.serviceType,
        tableLabel: dineIn.tableLabel,
      },
      { at: orderAt, restaurant, skipAvailabilityCheck: true },
    );

    // A hotel-only coupon the customer asked for but is not entitled to right now
    // (e.g. they left the hotel after applying it) must not silently vanish from the bill.
    if (dto.pricing?.couponCode && pricingResult.pricing?.couponError) {
      throw new ValidationError(pricingResult.pricing.couponError);
    }
    const inHotel = pricingResult.inHotel || null;

    const resolvedItems = pricingResult.items || [];
    const normalizedPricing = {
      subtotal: Number(pricingResult.pricing?.subtotal) || 0,
      tax: Number(pricingResult.pricing?.tax) || 0,
      packagingFee: Number(pricingResult.pricing?.packagingFee) || 0,
      deliveryFee: Number(pricingResult.pricing?.deliveryFee) || 0,
      deliveryFeeGst: Number(pricingResult.pricing?.deliveryFeeGst) || 0,
      platformFee: Number(pricingResult.pricing?.platformFee) || 0,
      quickDeliveryFee: Number(pricingResult.pricing?.quickDeliveryFee) || 0,
      deliveryMode:
        pricingResult.pricing?.deliveryMode === "quick" || dto.deliveryMode === "quick"
          ? "quick"
          : "basic",
      discount: Number(pricingResult.pricing?.discount) || 0,
      couponCode: pricingResult.pricing?.couponCode
        ? String(pricingResult.pricing.couponCode).trim().toUpperCase()
        : null,
      deliveryFeeWaived: Number(pricingResult.pricing?.deliveryFeeWaived) || 0,
      deliveryFeeWaivedRestaurantShare: Number(pricingResult.pricing?.deliveryFeeWaivedRestaurantShare) || 0,
      total: Number(pricingResult.pricing?.total) || 0,
      currency: String(pricingResult.pricing?.currency || "INR"),
      // Same road distance source as cart preview / delivery Rest→User.
      distanceKm: Number.isFinite(Number(pricingResult.pricing?.distanceKm))
        ? Number(pricingResult.pricing.distanceKm)
        : null,
      roadDistanceKm: Number.isFinite(Number(pricingResult.pricing?.roadDistanceKm))
        ? Number(pricingResult.pricing.roadDistanceKm)
        : null,
      straightLineDistanceKm: Number.isFinite(
        Number(pricingResult.pricing?.straightLineDistanceKm),
      )
        ? Number(pricingResult.pricing.straightLineDistanceKm)
        : null,
    };

    if (!Number.isFinite(normalizedPricing.total) || normalizedPricing.total <= 0) {
      throw new ValidationError("Order total must be greater than zero");
    }

    normalizedPricing.total = Math.round(normalizedPricing.total * 100) / 100;

    const payment = {
      method: paymentMethod,
      status: isCash ? "cod_pending" : isWallet ? "paid" : "created",
      amountDue: normalizedPricing.total || 0,
      razorpay: {},
      qr: {},
    };

    // Reuse pricing distance (already road-preferred) — do not call Directions again.
    let distanceKm = Number.isFinite(Number(normalizedPricing.distanceKm))
      ? Number(normalizedPricing.distanceKm)
      : await getDeliveryDistanceKm(restaurant, deliveryAddress);
    if (Number.isFinite(distanceKm)) {
      distanceKm = Number(distanceKm.toFixed(2));
    } else {
      distanceKm = null;
    }
    if (Number.isFinite(distanceKm)) {
      normalizedPricing.distanceKm = distanceKm;
      normalizedPricing.roadDistanceKm = distanceKm;
    }

    const feeSettings = await loadActiveFeeSettings();
    // Hotel staff carry in-hotel orders to the room: no rider, so no rider payout.
    const staffDelivered = inHotel?.deliveredByHotelStaff === true || inRestaurant;
    const riderEarning = staffDelivered ? 0 : calculateRiderEarning(feeSettings, distanceKm) || 0;
    
    // Calculate restaurant commission from subtotal
    let restaurantCommission = 0;
    try {
      const snapshot = await foodTransactionService.getRestaurantCommissionSnapshot({
        pricing: normalizedPricing,
        restaurantId: restaurantId
      });
      restaurantCommission = Number(snapshot?.commissionAmount) || 0;
    } catch (err) {
      logger.error(`Commission calculation failed for order: ${err.message}`);
    }

    normalizedPricing.restaurantCommission = restaurantCommission;

    // Provisional value; synced to the transaction's platformNetProfit (which also
    // accounts for the admin discount share) once the initial transaction is created.
    const platformProfit =
      (Number.isFinite(normalizedPricing.deliveryFee) ? normalizedPricing.deliveryFee : 0) +
      (Number.isFinite(normalizedPricing.deliveryFeeGst) ? normalizedPricing.deliveryFeeGst : 0) +
      (Number.isFinite(normalizedPricing.platformFee) ? normalizedPricing.platformFee : 0) +
      restaurantCommission -
      riderEarning;

    const isAwaitingOnlinePayment = isAwaitingOnlinePaymentMethod(paymentMethod);
    const initialStatus = isAwaitingOnlinePayment ? "pending_payment" : "created";
    const acceptanceWindowSeconds = await getOrderAcceptanceWindowSeconds();

    const order = new FoodOrder({
      userId: toObjectId(userId, 'User ID'),
      restaurantId: restaurantId,
      zoneId: dto.zoneId ? toObjectId(dto.zoneId, 'Zone ID') : toObjectId(restaurant.zoneId, 'Restaurant Zone ID'),
      items: resolvedItems.map(item => ({
        ...item,
        itemId: toObjectId(item.itemId, 'Item ID')
      })),
      deliveryAddress,
      customerName: String(dto.customerName || deliveryAddress.fullName || ""),
      customerPhone: String(dto.customerPhone || deliveryAddress.phone || ""),
      pricing: normalizedPricing,
      payment,
      orderStatus: initialStatus,
      acceptanceWindowSeconds,
      acceptanceDeadlineAt:
        initialStatus === "created" ? buildAcceptanceDeadline(new Date(), acceptanceWindowSeconds) : null,
      // 'in_house' keeps auto-dispatch away: tryAutoAssign only picks 'unassigned'/'assigned'.
      dispatch: { modeAtCreation: dispatchMode, status: staffDelivered ? "in_house" : "unassigned" },
      ...(inHotel
        ? {
            inHotel: {
              ...inHotel,
              restaurantId: toObjectId(inHotel.restaurantId, 'Restaurant ID'),
              spotId: inHotel.spotId ? toObjectId(inHotel.spotId, 'Spot ID') : null,
            },
          }
        : {}),
      statusHistory: [
        {
          at: new Date(),
          byRole: "SYSTEM",
          from: "",
          to: initialStatus,
          note: initialStatus === "pending_payment" ? "Order created, awaiting payment" : "Order placed",
        },
      ],
      note: String(dto.note || ""),
      deliveryInstructions: String(dto.deliveryInstructions || ""),
      sendCutlery: dto.sendCutlery !== false,
      deliveryFleet: String(dto.deliveryFleet || "standard"),
      scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
      riderEarning: Number(riderEarning) || 0,
      platformProfit: Number(platformProfit) || 0,
      serviceType: dineIn.serviceType,
      tableBookingId: dineIn.tableBookingId || null,
      tableLabel: dineIn.tableLabel || "",
      complimentaryItem: dineIn.complimentaryItem || "",
    });

    let cashfreePayload = null;

    if (paymentMethod === "razorpay" && isCashfreeConfigured()) {
      if (Math.round((normalizedPricing.total || 0) * 100) < 100)
        throw new ValidationError("Amount too low for online payment");
      try {
        const customer = await FoodUser.findById(order.userId).select("name email phone").lean();
        cashfreePayload = await createCashfreeOrder({
          orderId: `order_${order._id}_${Date.now().toString(36)}`,
          amount: normalizedPricing.total,
          purpose: "order",
          ref: order._id.toString(),
          customerId: `user_${order.userId}`,
          customerPhone: customer?.phone,
          customerName: customer?.name,
          customerEmail: customer?.email,
        });
        payment.razorpay = { orderId: cashfreePayload.orderId, paymentId: "", signature: "" };
        payment.status = "created";
        // Update order payment state before saving
        order.payment = payment;
      } catch (err) {
        logger.error(`Cashfree order creation failed: ${err.message}`);
        throw new ValidationError(err?.message || "Payment gateway error");
      }
    }

    await order.save();
    if (dineIn.tableBookingId) await markBookingSeated(dineIn.tableBookingId);

    if (!isAwaitingOnlinePayment) {
      void addOrderJob(
        {
          action: "ORDER_ACCEPTANCE_TIMEOUT_CHECK",
          orderMongoId: order._id?.toString?.(),
          orderId: order._id.toString(),
        },
        {
          delay: acceptanceWindowSeconds * 1000,
          removeOnComplete: true,
          removeOnFail: true,
          jobId: `order-accept-timeout-${order._id?.toString?.()}`,
        },
      ).catch((err) => {
        logger.warn(`Failed to enqueue acceptance timeout check: ${err?.message || err}`);
      });
    }

    if (isWallet) {
      try {
        await userWalletService.deductWalletBalance(userId, order.pricing.total, `Payment for order #${order.order_id || order._id}`, { orderId: order._id });
      } catch (err) {
        await FoodOrder.deleteOne({ _id: order._id });
        throw err;
      }
    }

    // Phase 2: Create initial transaction after payment is confirmed (online) or immediately (cash/wallet).
    if (!isAwaitingOnlinePayment) {
      try {
        const transaction = await foodTransactionService.createInitialTransaction(order);
        if (transaction && Number.isFinite(Number(transaction.amounts?.platformNetProfit))) {
          order.platformProfit = Number(transaction.amounts.platformNetProfit);
          await FoodOrder.updateOne(
            { _id: order._id },
            { $set: { platformProfit: order.platformProfit } },
          );
        }
      } catch (err) {
        logger.error(`[CRITICAL] Initial transaction failed for order ${order._id}: ${err.message}`);
      }
    }

    // Realtime + push notifications.
    try {
      // Nothing is pushed for an order still awaiting online payment.
      //
      // That push fired the instant the order record was created — while the
      // customer was sitting on the Razorpay sheet actually paying. Telling
      // someone to complete a payment they are in the middle of completing is
      // pure interruption, and it landed mid-transaction where it is most
      // likely to make them abandon.
      //
      // The customer cannot miss this state either: they are in the app, on the
      // payment screen, and an abandoned order is already handled by
      // abandonOnlinePaymentOrder. A push adds nothing a screen they are
      // looking at does not already say.
      if (!isAwaitingOnlinePayment) {
        await notifyOwnersSafely([{ ownerType: "USER", ownerId: userId }], {
          title: "Order Confirmed! 🍔",
          body: `Your order #${order.order_id || order._id} from ${restaurant.restaurantName || "the restaurant"} has been placed successfully.`,
          image: "https://sohr.in/sohr-logo.jpg?v=2",
          data: {
            type: "order_created",
            orderId: String(order._id),
            orderMongoId: order._id.toString(),
            link: `/food/user/orders/${order._id.toString()}`,
          },
        });
      }

      if (!isAwaitingOnlinePayment) {
        await notifyRestaurantNewOrder(order);
      }
    } catch (err) {
      logger.warn(`Notifications failed for order ${order._id}: ${err.message}`);
    }

    if (!isAwaitingOnlinePayment) {
      await incrementCouponUsageForOrder(order, userId);
    }

    const saved = normalizeOrderForClient(order);
    return { order: saved, cashfree: cashfreePayload };
  } catch (err) {
    logger.error(`Order placement error: ${err.message}`, { stack: err.stack, userId, dto });
    if (err instanceof ValidationError || err instanceof ForbiddenError || err instanceof NotFoundError) {
      throw err;
    }
    // Transform system errors to Generic validation error with 500 logging
    throw new ValidationError(err.message || "Something went wrong while placing your order. Please try again.");
  }
}

// ----- Verify payment -----
export async function verifyPayment(userId, dto) {
  const identity = buildOrderIdentityFilter(dto.orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (order.payment.status === "paid")
    return { order: normalizeOrderForClient(order), payment: order.payment };

  return completeOnlineOrderPayment(order, { byRole: "USER", byId: userId });
}

/** Webhook path: the customer paid but their browser never reported back. */
export async function settleCashfreeOrderPayment(cfOrderId) {
  const order = await FoodOrder.findOne({ "payment.razorpay.orderId": String(cfOrderId) });
  if (!order) return null;
  if (order.payment.status === "paid") return order;
  await completeOnlineOrderPayment(order, { byRole: "SYSTEM", byId: null });
  return order;
}

async function completeOnlineOrderPayment(order, actor) {
  const cfOrderId = String(order.payment?.razorpay?.orderId || "");
  if (!cfOrderId) throw new ValidationError("Payment verification failed");

  // Cashfree's own record decides: correct order, paid, and the exact amount.
  // Fail closed — the webhook remains the recovery path for transient errors.
  let confirmed;
  try {
    confirmed = await confirmCashfreeOrder(cfOrderId);
  } catch (err) {
    logger.error(`Cashfree order fetch failed for order ${order._id}: ${err?.message || err}`);
    throw new ValidationError("Payment verification failed. Please retry in a moment.");
  }
  if (!confirmed.paid) throw new ValidationError("Payment is not complete yet");

  const expectedPaise = Math.round((Number(order.pricing?.total) || 0) * 100);
  const paidPaise = Math.round(confirmed.amount * 100);
  if (
    confirmed.purpose !== "order" ||
    confirmed.ref !== order._id.toString() ||
    !Number.isFinite(paidPaise) ||
    paidPaise !== expectedPaise
  ) {
    order.payment.status = "failed";
    pushStatusHistory(order, {
      byRole: "SYSTEM",
      byId: null,
      from: order.orderStatus,
      to: order.orderStatus,
      note: `Payment rejected: amount/order mismatch (paid ${paidPaise} paise, expected ${expectedPaise} paise)`,
    });
    await order.save();
    logger.error(
      `Payment amount mismatch for order ${order._id}: paid ${paidPaise} paise, expected ${expectedPaise} paise, cf order ${cfOrderId}`,
    );
    throw new ValidationError("Payment verification failed");
  }

  // The browser and the webhook can both arrive here. Only the one that flips the status
  // goes on to confirm the order, so the restaurant is notified once.
  const claim = await FoodOrder.updateOne(
    { _id: order._id, "payment.status": { $ne: "paid" } },
    { $set: { "payment.status": "paid", "payment.razorpay.paymentId": confirmed.paymentId } },
  );
  if (claim.modifiedCount === 0) {
    const current = await FoodOrder.findById(order._id);
    return { order: normalizeOrderForClient(current), payment: current.payment };
  }

  order.payment.status = "paid";
  order.payment.razorpay.paymentId = confirmed.paymentId;

  // Self-service / dine-in orders are paid at the END (after collecting or eating), so a
  // verified payment completes the order instead of sending it to the restaurant as new.
  if (order.serviceType && order.serviceType !== "delivery") {
    await foodTransactionService
      .updateTransactionStatus(order._id, "captured", {
        status: "captured",
        razorpayPaymentId: confirmed.paymentId,
        recordedByRole: actor.byRole,
        recordedById: actor.byId ? new mongoose.Types.ObjectId(actor.byId) : undefined,
      })
      .catch((err) => logger.warn(`in-restaurant payment transaction sync failed: ${err?.message || err}`));
    const done = await updateOrderStatusRestaurant(order._id, order.restaurantId, "delivered", "Paid online");
    return { order: done, payment: done?.payment || order.payment };
  }
  
  const from = order.orderStatus;
  const acceptanceWindowSeconds = await getOrderAcceptanceWindowSeconds();
  order.orderStatus = "created";
  order.acceptanceWindowSeconds = acceptanceWindowSeconds;
  order.acceptanceDeadlineAt = buildAcceptanceDeadline(new Date(), acceptanceWindowSeconds);

  pushStatusHistory(order, {
    byRole: actor.byRole,
    byId: actor.byId,
    from: from,
    to: "created",
    note: "Payment verified, order confirmed",
  });
  await order.save();
  void addOrderJob(
    {
      action: "ORDER_ACCEPTANCE_TIMEOUT_CHECK",
      orderMongoId: order._id?.toString?.(),
      orderId: order._id.toString(),
    },
    {
      delay: acceptanceWindowSeconds * 1000,
      removeOnComplete: true,
      removeOnFail: true,
      jobId: `order-accept-timeout-${order._id?.toString?.()}`,
    },
  ).catch((err) => {
    logger.warn(`Failed to enqueue acceptance timeout check: ${err?.message || err}`);
  });

  try {
    const transaction = await foodTransactionService.createInitialTransaction(order);
    if (transaction && Number.isFinite(Number(transaction.amounts?.platformNetProfit))) {
      order.platformProfit = Number(transaction.amounts.platformNetProfit);
      await FoodOrder.updateOne(
        { _id: order._id },
        { $set: { platformProfit: order.platformProfit } },
      );
    }
  } catch (err) {
    logger.error(`[CRITICAL] Initial transaction failed for order ${order._id}: ${err.message}`);
  }

  await incrementCouponUsageForOrder(order, order.userId);

  await foodTransactionService.updateTransactionStatus(order._id, 'captured', {
    status: 'captured',
    razorpayPaymentId: confirmed.paymentId,
    recordedByRole: actor.byRole,
    recordedById: actor.byId ? new mongoose.Types.ObjectId(actor.byId) : undefined
  });

  // After online payment is verified, now notify restaurant about the new order.
  await notifyRestaurantNewOrder(order);

  // No "Payment Successful" push.
  //
  // This can only ever fire while the customer is watching the confirmation
  // screen that says the same thing — verification happens in the same request
  // that returns them to it. Between this and the pending-payment prompt above,
  // a single online checkout produced three notifications before the restaurant
  // had even seen the order.
  //
  // The pushes that survive are the ones a customer genuinely cannot see
  // without them: the restaurant accepting, the rider collecting, and delivery.
  // Those arrive minutes later, when the app is likely closed.

  return { order: normalizeOrderForClient(order), payment: order.payment };
}

export async function abandonOnlinePaymentOrder(userId, orderId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (String(order.orderStatus || "").toLowerCase() !== "pending_payment") {
    throw new ValidationError("Order is not awaiting payment");
  }

  // Closing the payment window doesn't prove the customer didn't pay. Check first, so a
  // paid order is confirmed instead of deleted.
  const cfOrderId = order.payment?.razorpay?.orderId;
  if (cfOrderId) {
    const confirmed = await confirmCashfreeOrder(cfOrderId).catch(() => null);
    if (!confirmed) throw new ValidationError("Could not confirm the payment state. Please try again.");
    if (confirmed.paid) {
      await completeOnlineOrderPayment(order, { byRole: "USER", byId: userId });
      return { deleted: false, paid: true, orderId: order._id.toString() };
    }
  }

  const deleted = await deletePendingPaymentOrder(order);
  if (!deleted) throw new ValidationError("Could not abandon payment");

  return { deleted: true, orderId: order._id.toString() };
}

// ----- Auto-assign -----

/**
 * Start or continue a smart cascading dispatch.
 * @param {string} orderId - Mongo ID of the order.
 * @param {object} options - Options (retry count, etc)
 */
export async function tryAutoAssign(orderId, options = {}) {
    return dispatchService.tryAutoAssign(orderId, options);
}

/**
 * Triggered by worker after 60 seconds of zero response.
 */
export async function processDispatchTimeout(orderId, partnerId, options = {}) {
    return dispatchService.processDispatchTimeout(orderId, partnerId, options);
}

// ----- User: list, get, cancel -----
export async function listOrdersUser(userId, query) {
  await expireStalePendingPaymentOrders();
  await expireUnacceptedOrders();
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = { 
    userId: new mongoose.Types.ObjectId(userId),
    orderStatus: { $ne: 'pending_payment' }
  };
  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate(
        "restaurantId",
        "restaurantName profileImage area city location rating totalRatings",
      )
      .populate("dispatch.deliveryPartnerId", "name fullName phone phoneNumber rating totalRatings profilePhoto vehicleType vehicleName vehicleNumber totalDeliveries")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  return buildPaginatedResult({
    docs: docs.map((doc) => normalizeOrderForClient(doc)),
    total,
    page,
    limit,
  });
}

/**
 * Full money split + audit history for the admin order detail view.
 * Sourced from FoodTransaction (queried by orderId — the order backlink is best-effort).
 */
async function buildAdminTransactionView(orderMongoId) {
  try {
    const tx = await FoodTransaction.findOne({ orderId: orderMongoId }).lean();
    if (!tx) return null;
    return {
      status: tx.status || null,
      paymentMethod: tx.paymentMethod || tx.payment?.method || null,
      amounts: tx.amounts || null,
      settlement: tx.settlement || null,
      history: Array.isArray(tx.history)
        ? tx.history.map((entry) => ({
            kind: entry.kind,
            amount: entry.amount ?? null,
            at: entry.at || null,
            note: entry.note || "",
            byRole: entry.recordedBy?.role || null,
          }))
        : [],
    };
  } catch (err) {
    logger.warn(`buildAdminTransactionView failed for order ${orderMongoId}: ${err?.message || err}`);
    return null;
  }
}

/**
 * Restaurant-safe earnings breakdown for the restaurant order detail view.
 * Never includes platform economics (platformNetProfit, riderShare, adminDiscountShare).
 */
function buildRestaurantFinanceViewSync(order, tx = null) {
  const pricing = order?.pricing || {};
  const subtotal = Number(pricing.subtotal) || 0;
  const packagingFee = Number(pricing.packagingFee) || 0;

  if (tx?.amounts) {
    return {
      itemTotal: subtotal,
      packagingFee,
      commission: Number(tx.amounts.restaurantCommission) || 0,
      restaurantDiscountShare: Number(tx.amounts.restaurantDiscountShare) || 0,
      discount: Number(pricing.discount) || 0,
      taxAmount: Number(tx.amounts.taxAmount ?? pricing.tax) || 0,
      totalCustomerPaid: Number(tx.amounts.totalCustomerPaid ?? pricing.total) || 0,
      netPayout: Number(tx.amounts.restaurantShare) || 0,
      isSettled: Boolean(tx.settlement?.isRestaurantSettled),
      settledAt: tx.settlement?.restaurantSettledAt || null,
    };
  }

  const commission = Number(pricing.restaurantCommission) || 0;
  const netPayout = Math.max(0, Math.round((subtotal + packagingFee - commission) * 100) / 100);
  return {
    itemTotal: subtotal,
    packagingFee,
    commission,
    restaurantDiscountShare: 0,
    discount: Number(pricing.discount) || 0,
    taxAmount: Number(pricing.tax) || 0,
    totalCustomerPaid: Number(pricing.total) || 0,
    netPayout,
    isSettled: false,
    settledAt: null,
  };
}

async function buildRestaurantFinanceView(order) {
  try {
    const tx = await FoodTransaction.findOne({ orderId: order._id }).lean();
    return buildRestaurantFinanceViewSync(order, tx);
  } catch (err) {
    logger.warn(`buildRestaurantFinanceView failed for order ${order?._id}: ${err?.message || err}`);
    return buildRestaurantFinanceViewSync(order, null);
  }
}

export async function getOrderById(
  orderId,
  { userId, restaurantId, deliveryPartnerId, admin } = {},
) {
  await expireUnacceptedOrders();
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne(identity)
    .populate(
      "restaurantId",
      "restaurantName ownerPhone profileImage area city location rating totalRatings primaryContactNumber",
    )
    .populate("dispatch.deliveryPartnerId", "name fullName phone phoneNumber rating totalRatings profilePhoto vehicleType vehicleName vehicleNumber totalDeliveries lastLat lastLng lastLocationAt")
    .populate("userId", "name fullName phone email")
    .select("+deliveryOtp")
    .lean();
  if (!order) throw new NotFoundError("Order not found");

  if (admin) {
    const out = normalizeOrderForClient(order);
    out.transaction = await buildAdminTransactionView(order._id);
    return out;
  }

  const orderUserId = order.userId?._id?.toString() || order.userId?.toString();
  const orderRestaurantId = order.restaurantId?._id?.toString() || order.restaurantId?.toString();
  const orderPartnerId = order.dispatch?.deliveryPartnerId?._id?.toString() || order.dispatch?.deliveryPartnerId?.toString();

  if (userId && orderUserId !== userId.toString())
    throw new ForbiddenError("Not your order");
  if (restaurantId && orderRestaurantId !== restaurantId.toString())
    throw new ForbiddenError("Not your restaurant order");
  if (deliveryPartnerId && orderPartnerId !== deliveryPartnerId.toString())
    throw new ForbiddenError("Not assigned to you");

  if (restaurantId) {
    const out = sanitizeOrderForExternal(order);
    out.finance = await buildRestaurantFinanceView(order);
    return out;
  }

  if (deliveryPartnerId) {
    return sanitizeOrderForDeliveryPartner(order);
  }

  if (userId) {
    const drop = order.deliveryVerification?.dropOtp || {};
    const secret = String(order.deliveryOtp || "").trim();
    const out = normalizeOrderForClient(order);
    delete out.deliveryOtp;
    out.deliveryVerification = {
      ...(order.deliveryVerification || {}),
      dropOtp: {
        required: Boolean(drop.required),
        verified: Boolean(drop.verified),
      },
    };
    if (!drop.verified && secret) {
      out.handoverOtp = secret;
    }

    // deliveryState.currentLocation is derived from order.lastRiderLocation, which
    // is only written once the rider emits a location-update FOR THIS ORDER — so
    // before pickup it is null and every customer-side screen reading riderLat
    // silently fell back to the restaurant's coordinates. The assigned partner's
    // own last ping is a real position, so use it when we have nothing better.
    const partner = order.dispatch?.deliveryPartnerId;
    if (!out.deliveryState?.currentLocation && partner?._id) {
      const pLat = Number(partner.lastLat);
      const pLng = Number(partner.lastLng);
      if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
        out.deliveryState = {
          ...(out.deliveryState || {}),
          currentLocation: { lat: pLat, lng: pLng },
          currentLocationAt: partner.lastLocationAt || null,
        };
      }
    }

    return out;
  }

  return sanitizeOrderForExternal(order);
}

export async function getDropOtpUser(orderId, userId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");
  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  }).select("+deliveryOtp");
  if (!order) throw new NotFoundError("Order not found");

  const phase = order.deliveryState?.currentPhase;
  const status = order.orderStatus;
  const eligiblePhases = ["at_drop", "en_route_to_delivery"];
  const isEligible = eligiblePhases.includes(phase) || status === "picked_up";

  if (!isEligible) {
    throw new ValidationError(
      "Rider is still at the restaurant. Wait for them to pick up your order to see the OTP."
    );
  }

  return { otp: order.deliveryOtp };
}

/**
 * Watchdog: Recovers orders stuck in 'assigned' or 'preparing' status for too long.
 * Should be called on server startup.
 */
/**
 * Closes trips that were picked up but never completed.
 *
 * Riders forget to tap "delivered", or lose the app mid-trip, and the order then
 * sits open forever: it blocks them from taking another job, keeps showing as live
 * to the customer, and never reaches the restaurant's completed list.
 *
 * DELIBERATELY LIMITED TO POST-PICKUP STATES. Marking any four-hour-old order
 * delivered would sweep up ones that were never accepted, never cooked and never
 * paid for, and record them as fulfilled — which feeds restaurant payouts and rider
 * earnings for food that does not exist. Orders still in created/confirmed/preparing
 * were never picked up; those are the acceptance-window expiry's job to cancel, not
 * this one's to complete.
 *
 * Marks the order only. Settlement is left alone on purpose: an auto-closed trip is
 * unverified — nobody confirmed the customer received anything — so paying it out
 * automatically would make a guess irreversible. Each one is logged so it can be
 * reviewed.
 */
export async function autoDeliverStaleOrders() {
  const cutoffHours = Number(process.env.AUTO_DELIVER_AFTER_HOURS) || 4;
  const cutoff = new Date(Date.now() - cutoffHours * 60 * 60 * 1000);

  const stale = await FoodOrder.find({
    orderStatus: { $in: ['picked_up', 'reached_drop'] },
    // Age from the pickup, not order creation: a trip picked up 10 minutes ago on a
    // five-hour-old scheduled order is perfectly healthy.
    $or: [
      { 'deliveryState.pickedUpAt': { $lte: cutoff } },
      { 'deliveryState.pickedUpAt': null, updatedAt: { $lte: cutoff } },
    ],
  })
    .select('_id order_id orderStatus deliveryState userId restaurantId dispatch')
    .limit(200)
    .lean();

  if (!stale.length) return 0;

  let closed = 0;
  for (const order of stale) {
    try {
      const now = new Date();
      // Guard on the status inside the update so a rider completing the trip in
      // this same moment wins, rather than being overwritten by the sweep.
      const updated = await FoodOrder.findOneAndUpdate(
        { _id: order._id, orderStatus: { $in: ['picked_up', 'reached_drop'] } },
        {
          $set: {
            orderStatus: 'delivered',
            'deliveryState.deliveredAt': order.deliveryState?.deliveredAt || now,
          },
          $push: {
            statusHistory: {
              at: now,
              byRole: 'ADMIN',
              from: order.orderStatus,
              to: 'delivered',
              note: `Auto-closed after ${cutoffHours}h without completion`,
            },
          },
        },
        { new: true },
      ).lean();

      if (!updated) continue;
      closed += 1;
      logger.warn(
        `[AutoDeliver] Order ${updated.order_id || updated._id} closed automatically ` +
          `after ${cutoffHours}h in '${order.orderStatus}'. Settlement NOT run — review manually.`,
      );

      enqueueOrderEvent('order_auto_delivered', {
        orderMongoId: updated._id?.toString?.(),
        orderId: updated._id.toString(),
        previousStatus: order.orderStatus,
      });
    } catch (err) {
      logger.error(`[AutoDeliver] Failed to close order ${order._id}: ${err?.message || err}`);
    }
  }

  if (closed > 0) logger.warn(`[AutoDeliver] Closed ${closed} stale trip(s).`);
  return closed;
}

export async function recoverStuckOrders() {
  const now = new Date();
  const FIVE_MIN = 5 * 60 * 1000;
  const TWO_MIN = 2 * 60 * 1000;

  try {
    // 1. Stuck in 'assigned' (partner never accepted) for > 2m
    const stuckAssigned = await FoodOrder.find({
      'dispatch.status': 'assigned',
      'dispatch.acceptedAt': { $exists: false },
      'dispatch.assignedAt': { $lt: new Date(now - TWO_MIN) },
      orderStatus: { $nin: ['delivered', 'cancelled_by_user', 'cancelled_by_restaurant'] }
    });

    if (stuckAssigned.length > 0) {
      logger.info(`Watchdog: Healing ${stuckAssigned.length} stuck assigned orders.`);
      for (const order of stuckAssigned) {
        // Reset status to unassigned and re-trigger auto-assign
        order.dispatch.status = 'unassigned';
        order.dispatch.deliveryPartnerId = null;
        await order.save();
        await tryAutoAssign(order._id);
      }
    }

    // 2. Clear old dispatching locks (cleanup in case of crash)
    await FoodOrder.updateMany(
      { 'dispatch.dispatchingAt': { $lt: new Date(now - FIVE_MIN) } },
      { $unset: { 'dispatch.dispatchingAt': '' } }
    );

  } catch (err) {
    logger.error(`Watchdog recovery error: ${err.message}`);
  }
}

export async function resyncState(userId, role) {
  if (role === "USER") {
    const order = await FoodOrder.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      orderStatus: {
        $nin: [
          "delivered",
          "cancelled_by_user",
          "cancelled_by_restaurant",
          "cancelled_by_admin",
        ],
      },
    })
      .select("+deliveryOtp")
      .sort({ createdAt: -1 })
      .lean();

    if (order) {
      const out = normalizeOrderForClient(order);
      // The pickup PIN is between the kitchen and the rider; the customer never needs it.
      delete out.pickupPin;
      // Re-add handover OTP if order is picked up
      if (
        (order.deliveryState?.currentPhase === "at_drop" || order.orderStatus === "picked_up") &&
        !order.deliveryVerification?.dropOtp?.verified &&
        order.deliveryOtp
      ) {
        out.handoverOtp = order.deliveryOtp;
      }
      return { activeOrder: out };
    }
    return { activeOrder: null };
  }

  if (role === "DELIVERY_PARTNER") {
    const order = await FoodOrder.findOne({
      "dispatch.deliveryPartnerId": new mongoose.Types.ObjectId(userId),
      "dispatch.status": { $in: ["assigned", "accepted"] },
      orderStatus: {
        $nin: ["delivered", "cancelled_by_user", "cancelled_by_restaurant"],
      },
    })
      .populate("restaurantId")
      .lean();
    return { activeOrder: order ? sanitizeOrderForDeliveryPartner(order) : null };
  }

  return {};
}

export async function cancelOrder(orderId, userId, reason) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");

  const allowed = ["created"];
  if (!allowed.includes(order.orderStatus))
    throw new ValidationError("Order cannot be cancelled");

  const from = order.orderStatus;
  order.orderStatus = "cancelled_by_user";
  pushStatusHistory(order, {
    byRole: "USER",
    byId: userId,
    from,
    to: "cancelled_by_user",
    note: reason || "",
  });

  const paymentMethod = String(order.payment?.method || "cash").toLowerCase();
  const paymentStatus = String(order.payment?.status || "cod_pending").toLowerCase();
  try {
    await applyCancellationRefund(order, { cancelledBy: 'user' });
  } catch (err) {
    console.error(`Refund processing error for Order ${orderId}:`, err);
    order.payment.refund = { status: "failed", amount: order.pricing.total };
  }

  await order.save();

  enqueueOrderEvent("order_cancelled_by_user", {
    orderMongoId: order._id?.toString?.(),
    orderId: order._id.toString(),
    userId,
    reason: reason || "",
  });

  // Sync transaction status
  try {
    const finalPaymentMethod = String(order.payment?.method || paymentMethod || "cash").toLowerCase();
    const finalPaymentStatus = String(order.payment?.status || paymentStatus || "cod_pending").toLowerCase();
    const isOnlinePaid =
      finalPaymentMethod === "razorpay" &&
      (finalPaymentStatus === "paid" || finalPaymentStatus === "refunded");
    await foodTransactionService.updateTransactionStatus(order._id, 'cancelled_by_user', {
        status: isOnlinePaid ? 'refunded' : 'failed',
        note: `Order cancelled by user: ${reason || "No reason"}`,
        recordedByRole: 'USER',
        recordedById: userId
    });
  } catch (err) {
    logger.warn(`cancelOrder transaction sync failed: ${err?.message || err}`);
  }

  // Notify User and Restaurant about the cancellation
  const finalPaymentMethod = String(order.payment?.method || paymentMethod || "cash").toLowerCase();
  const finalPaymentStatus = String(order.payment?.status || paymentStatus || "cod_pending").toLowerCase();
  const isOnlinePaid =
    finalPaymentMethod === "razorpay" &&
    (finalPaymentStatus === "paid" || finalPaymentStatus === "refunded");
  const refundDetail = isOnlinePaid ? ` Your refund of ₹${order.pricing.total} is being processed and will be credited to your original payment method within 5-7 working days.` : "";
  
  await notifyOwnersSafely(
    [
      { ownerType: "USER", ownerId: userId },
      { ownerType: "RESTAURANT", ownerId: order.restaurantId },
    ],
    {
      title: "Order Cancelled ❌",
      body: `Order #${order.order_id || order._id} has been cancelled successfully.${refundDetail}`,
      image: "https://sohr.in/sohr-logo.jpg?v=2",
      data: {
        type: "order_cancelled",
        orderId: String(order._id.toString()),
        orderMongoId: String(order._id),
      },
    },
  );

  // Real-time: status update via socket
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        orderStatus: order.orderStatus,
        message: `Order #${order.order_id || order._id} has been cancelled successfully.${refundDetail}`
      };
      io.to(rooms.user(userId)).emit("order_status_update", payload);
      io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", payload);
    }
  } catch (err) {
    logger.warn(`cancelOrder socket emit failed: ${err?.message || err}`);
  }

  return normalizeOrderForClient(order);
}

export async function submitOrderRatings(orderId, userId, dto) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  if (String(order.orderStatus) !== "delivered") {
    throw new ValidationError("You can rate only delivered orders");
  }

  const hasDeliveryPartner = !!order.dispatch?.deliveryPartnerId;
  if (hasDeliveryPartner && !dto.deliveryPartnerRating) {
    throw new ValidationError("Delivery partner rating is required");
  }

  const restaurantAlreadyRated = Number.isFinite(
    Number(order?.ratings?.restaurant?.rating),
  );
  const deliveryAlreadyRated = Number.isFinite(
    Number(order?.ratings?.deliveryPartner?.rating),
  );
  if (restaurantAlreadyRated || (hasDeliveryPartner && deliveryAlreadyRated)) {
    throw new ValidationError("Ratings already submitted for this order");
  }

  const now = new Date();
  order.ratings = order.ratings || {};
  order.ratings.restaurant = {
    rating: dto.restaurantRating,
    comment: dto.restaurantComment || "",
    ratedAt: now,
  };

  if (hasDeliveryPartner) {
    order.ratings.deliveryPartner = {
      rating: dto.deliveryPartnerRating,
      comment: dto.deliveryPartnerComment || "",
      ratedAt: now,
    };
  }

  // Per-dish ratings. Only items actually on this order count — otherwise a
  // customer could rate any dish on the menu, from one cheap order.
  const orderedItems = new Map(
    (order.items || []).map((it) => [String(it.itemId), it]),
  );
  const itemRatings = Array.isArray(dto.itemRatings) ? dto.itemRatings : [];
  const seenItemIds = new Set();
  for (const entry of itemRatings) {
    const itemId = String(entry.itemId || "").trim();
    const ordered = orderedItems.get(itemId);
    if (!ordered) {
      throw new ValidationError("You can only rate dishes from this order");
    }
    if (seenItemIds.has(itemId)) {
      throw new ValidationError("Each dish can be rated only once");
    }
    seenItemIds.add(itemId);
    order.ratings.items.push({
      itemId,
      name: ordered.name || "",
      rating: entry.rating,
      comment: entry.comment || "",
      ratedAt: now,
    });
  }

  await Promise.all([
    applyAggregateRating(
      FoodRestaurant,
      order.restaurantId,
      dto.restaurantRating,
    ),
    hasDeliveryPartner
      ? applyAggregateRating(
          FoodDeliveryPartner,
          order.dispatch.deliveryPartnerId,
          dto.deliveryPartnerRating,
        )
      : Promise.resolve(),
    ...itemRatings.map((entry) =>
      applyAggregateRating(FoodItem, entry.itemId, entry.rating),
    ),
  ]);

    await order.save();
    enqueueOrderEvent('order_ratings_submitted', {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        userId,
        restaurantRating: dto.restaurantRating,
        deliveryPartnerRating: hasDeliveryPartner ? dto.deliveryPartnerRating : null
    });

    // The controller responds with { order }, so returning nothing shipped
    // `order: undefined` on every successful rating.
    return normalizeOrderForClient(order);
}

/**
 * Delivery partner rates the customer after handover.
 *
 * Kept separate from submitOrderRatings rather than folded into it: the two are
 * written by different roles at different times, and sharing the one-shot guard
 * would mean whichever side rated first locked the other out.
 */
export async function submitCustomerRating(orderId, deliveryPartnerId, dto) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError("Order not found");

  if (
    String(order.dispatch?.deliveryPartnerId || "") !==
    String(deliveryPartnerId)
  ) {
    throw new ForbiddenError("Not your order");
  }
  if (String(order.orderStatus) !== "delivered") {
    throw new ValidationError("You can rate only delivered orders");
  }
  if (Number.isFinite(Number(order?.ratings?.customer?.rating))) {
    throw new ValidationError("You have already rated this customer");
  }

  order.ratings = order.ratings || {};
  order.ratings.customer = {
    rating: dto.rating,
    comment: dto.comment || "",
    ratedAt: new Date(),
  };

  await applyAggregateRating(FoodUser, order.userId, dto.rating);
  await order.save();

  return {
    orderId: order.order_id || order._id.toString(),
    orderMongoId: order._id.toString(),
    customerRating: order.ratings.customer,
  };
}

export async function updateOrderInstructions(orderId, userId, instructions) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne({
    ...identity,
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (!order) throw new NotFoundError("Order not found");
  
  const allowedStatuses = ['created', 'confirmed', 'preparing'];
  if (!allowedStatuses.includes(order.orderStatus)) {
    throw new ValidationError("Instructions can no longer be updated for this order");
  }

  order.deliveryInstructions = String(instructions || "").trim();
  await order.save();
  return order;
}

// ----- Restaurant -----
export async function listOrdersRestaurant(restaurantId, query) {
  await expireUnacceptedOrders({
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
  });
  const { page, limit, skip } = buildPaginationOptions(query);
  const filter = {
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    $or: [
      // razorpay_qr = collected at the door, same as cash — see canExposeOrderToRestaurant.
      { "payment.method": { $in: ["cash", "wallet", "razorpay_qr"] } },
      { "payment.status": { $in: ["paid", "authorized", "captured", "settled", "refunded"] } },
    ],
  };

  const startDateRaw = query?.startDate || query?.from;
  const endDateRaw = query?.endDate || query?.to;
  if (startDateRaw || endDateRaw) {
    const createdAt = {};
    const start = startDateRaw ? new Date(startDateRaw) : null;
    const end = endDateRaw ? new Date(endDateRaw) : null;
    if (start && !Number.isNaN(start.getTime())) {
      start.setHours(0, 0, 0, 0);
      createdAt.$gte = start;
    }
    if (end && !Number.isNaN(end.getTime())) {
      end.setHours(23, 59, 59, 999);
      createdAt.$lte = end;
    }
    if (Object.keys(createdAt).length > 0) {
      filter.createdAt = createdAt;
    }
  }

  const statusRaw = query?.orderStatus || query?.status;
  if (statusRaw) {
    const statuses = String(statusRaw)
      .split(",")
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean);
    if (statuses.length > 0) {
      filter.orderStatus = { $in: statuses };
    }
  }

  const searchRaw = String(query?.search || query?.orderId || "").trim();
  if (searchRaw) {
    const escaped = searchRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$and = [
      ...(Array.isArray(filter.$and) ? filter.$and : []),
      {
        $or: [
          { orderId: { $regex: escaped, $options: "i" } },
          { order_id: { $regex: escaped, $options: "i" } },
        ],
      },
    ];
  }

  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .populate("userId", "name phone email profileImage")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);

  const orderIds = docs.map((doc) => doc._id);
  const transactions = orderIds.length > 0
    ? await FoodTransaction.find({ orderId: { $in: orderIds } })
        .select("orderId amounts settlement")
        .lean()
    : [];
  const txByOrderId = new Map(
    transactions.map((tx) => [String(tx.orderId), tx]),
  );

  const normalizedOrders = docs.map((doc) => {
    const out = normalizeOrderForClient(doc);
    out.finance = buildRestaurantFinanceViewSync(doc, txByOrderId.get(String(doc._id)) || null);
    return out;
  });

  const paginated = buildPaginatedResult({ docs: normalizedOrders, total, page, limit });
  return {
    ...paginated,
    orders: paginated.data,
    pagination: {
      page: paginated.meta.page,
      limit: paginated.meta.limit,
      total: paginated.meta.total,
      totalPages: paginated.meta.totalPages,
      pages: paginated.meta.totalPages,
    },
  };
}

export async function updateOrderStatusRestaurant(
  orderId,
  restaurantId,
  orderStatus,
  note = "",
) {
  await expireUnacceptedOrders({
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
  });
  const identity = buildOrderIdentityFilter(orderId);
  let order = await FoodOrder.findOne({
    ...identity,
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
  });
  if (!order) throw new NotFoundError("Order not found");

  // An unpaid order must never be actionable by the restaurant. pending_payment is absent
  // from STATUS_PRIORITY, so isStatusAdvance() treats it as 0 and lets ANY target status
  // through — a restaurant could walk an abandoned, never-paid order all the way to
  // 'delivered', which then counts toward its payout. Same gate the order list uses.
  if (!canExposeOrderToRestaurant(order)) {
    throw new ValidationError("This order is not payable yet and cannot be updated");
  }

  const targetStatus = String(orderStatus || "").toLowerCase();
  if (targetStatus === "preparing" || targetStatus === "confirmed") {
    const now = new Date();
    const deadline = order.acceptanceDeadlineAt ? new Date(order.acceptanceDeadlineAt) : null;
    if (deadline && deadline.getTime() <= now.getTime()) {
      await expireUnacceptedOrders({ _id: order._id });
      throw new ValidationError("Order acceptance window has expired");
    }
  }
  const from = order.orderStatus;
  if (!isStatusAdvance(from, orderStatus)) {
    throw new ValidationError(
      `Current order status '${from}' is further ahead than '${orderStatus}'. Order cannot be moved backwards.`
    );
  }

  order.orderStatus = orderStatus;
  // The acceptance window exists only to auto-cancel orders the restaurant never acted
  // on. It was never cleared once they did, so expireUnacceptedOrders (which sweeps
  // 'created' AND 'confirmed') later cancelled confirmed, actively-dispatching orders as
  // "Not accepted by restaurant". Retire the deadline now that the restaurant has acted.
  order.acceptanceDeadlineAt = null;

  const normalizedPaymentMethod = String(order.payment?.method || "cash").toLowerCase();
  const prevPaymentStatus = String(order.payment?.status || "cod_pending").toLowerCase();
  if (String(orderStatus) === "delivered" && normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending") {
    // COD should become paid once delivery is completed, even in restaurant-managed status updates.
    order.payment.status = "paid";
  }

  pushStatusHistory(order, {
    byRole: "RESTAURANT",
    byId: restaurantId,
    from,
    to: orderStatus,
    note: note || "",
  });
  await order.save();

  if (String(orderStatus) === "delivered") {
    try {
      const ledgerKind =
        normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending"
          ? "cod_marked_paid_on_delivery"
          : "payment_snapshot_sync";
      await foodTransactionService.updateTransactionStatus(order._id, ledgerKind, {
        status: "captured",
        recordedByRole: "RESTAURANT",
        recordedById: restaurantId,
        note: `Delivery completed from restaurant flow. Prev payment status: ${prevPaymentStatus}`,
      });
    } catch (err) {
      logger.warn(`updateOrderStatusRestaurant delivered transaction sync failed: ${err?.message || err}`);
    }
    // Rewards only for orders the restaurant itself hands over (hotel staff /
    // self-orders). A restaurant marking a rider order delivered must not be a way
    // to trigger referral payouts.
    if (
      order.inHotel?.deliveredByHotelStaff ||
      order.orderType === "MERCHANT_SELF" ||
      (order.serviceType && order.serviceType !== "delivery")
    ) {
      runPostDeliveryHooks(order._id);
    }
    // Table bill paid: free the table and drop the booking off the customer's Home.
    if (order.serviceType === "dine_in" && order.tableBookingId) {
      await markBookingCompleted(order.tableBookingId).catch((err) =>
        logger.warn(`table booking complete failed: ${err?.message || err}`),
      );
    }
  }

  // Custom messages / titles for status updates
  let title = `Order ${order._id.toString()} updated`;
  let body = `Status changed to ${String(orderStatus).replace(/_/g, " ")}`;

  if (orderStatus === "confirmed") {
    title = "Order Accepted! 🧑‍🍳";
    body = "The restaurant has accepted your order and is starting to prepare it.";
  } else if (orderStatus === "preparing") {
    title = "Food is being prepared! 🍳";
    body = "Your food is currently being prepared by the restaurant.";
  } else if (orderStatus === "ready_for_pickup") {
    title = "Food is ready! 🛍️";
    body = "Your order is ready and waiting to be picked up.";
    if (order.serviceType === "self_service") {
      title = `Order #${order.displayNumber || order.order_id || ""} is ready! 🎉`;
      body = "Please collect your food from the counter.";
    } else if (order.serviceType === "dine_in") {
      title = "Your food is on its way to your table 🍽️";
      body = `Table ${order.tableLabel || ""}: enjoy your meal!`;
    }
  } else if (String(orderStatus).includes("cancel")) {
    const isOnlinePaid = order.payment.method === "razorpay" && (order.payment.status === "paid" || order.payment.status === "refunded");
    const refundDetail = isOnlinePaid ? ` Your refund of ₹${order.pricing.total} is being processed and will be credited to your original payment method within 5-7 working days.` : "";
    
    title = "Order Cancelled ❌";
    body = (note && String(note).trim()) ? note : `Unfortunately, your order has been cancelled by the restaurant.${refundDetail}`;
  }

  // Real-time: status update to restaurant room.
  try {
    const io = getIO();
    if (io) {
      console.log(
        `[DEBUG] Emitting status update to restaurant ${restaurantId} and user ${order.userId}: ${orderStatus}`,
      );
      const payload = {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        orderStatus: order.orderStatus,
        note: order.note || "",
        statusNote: note || "",
        title,
        message: body,
      };
      
      const restRoom = rooms.restaurant(restaurantId);
      const userRoom = rooms.user(order.userId);
      
      console.log(`[DEBUG] Emitting order_status_update to rooms: ${restRoom}, ${userRoom}`);
      io.to(restRoom).emit("order_status_update", payload);
      io.to(userRoom).emit("order_status_update", payload);
      
      // Notify assigned rider via socket if they exist
      const assignedRiderId = order.dispatch?.deliveryPartnerId;
      if (assignedRiderId) {
          const riderRoom = rooms.delivery(assignedRiderId);
          console.log(`[DEBUG] Emitting order_status_update to rider room: ${riderRoom}`);
          io.to(riderRoom).emit("order_status_update", payload);
      }
    }

    // Who actually needs telling about THIS status.
    //
    // Everyone used to be pushed for every transition, which meant a customer
    // got five notifications between paying and eating, and the restaurant got
    // pushed about a status it had just set itself on the screen it was looking
    // at. Volume like that trains people to swipe alerts away, which is how a
    // genuinely important one gets missed.
    const status = String(orderStatus || "");
    const isCancellation = status.includes("cancel");

    // ready_for_pickup and preparing are kitchen states. The customer already
    // knows the order was accepted and cannot act on either, so they are noise
    // to them — but they matter to the rider, who is being dispatched on them.
    const CUSTOMER_RELEVANT = ["confirmed", "picked_up", "delivered"];
    // Inside the restaurant the customer IS waiting on "ready": it is their cue to go to the counter.
    if (order.serviceType && order.serviceType !== "delivery") CUSTOMER_RELEVANT.push("ready_for_pickup");
    const notifyList = [];

    if (isCancellation || CUSTOMER_RELEVANT.includes(status)) {
      notifyList.push({ ownerType: "USER", ownerId: order.userId });
    }

    // The restaurant is the one making these changes; a push echoing its own tap
    // back at it is pure noise. A cancellation may come from support or the
    // customer, so that one it does need.
    if (isCancellation) {
      notifyList.push({ ownerType: "RESTAURANT", ownerId: restaurantId });
    }

    const assignedRiderId = order.dispatch?.deliveryPartnerId;
    if (assignedRiderId) {
      notifyList.push({ ownerType: "DELIVERY_PARTNER", ownerId: assignedRiderId });
    }


    let riderTitle = `Order #${order.order_id || order._id} updated`;
    let riderBody = `The order status is now ${String(orderStatus).replace(/_/g, " ")}.`;

    if (String(orderStatus).includes("cancel")) {
      riderTitle = "Order Cancelled ❌";
      riderBody = `Order #${order.order_id || order._id} has been cancelled. Please stop your current task.`;
      
      // Sync transaction status
      try {
        const isOnlinePaid = order.payment.method === "razorpay" && (order.payment.status === "paid" || order.payment.status === "refunded");
        await foodTransactionService.updateTransactionStatus(order._id, 'cancelled_by_restaurant', {
            status: isOnlinePaid ? 'refunded' : 'failed',
            note: `Order cancelled by restaurant/admin`,
            recordedByRole: 'RESTAURANT',
            recordedById: restaurantId
        });
      } catch (err) {
        logger.warn(`updateOrderStatusRestaurant transaction sync failed: ${err?.message || err}`);
      }
    }

    // Fire-and-forget: notifyOwnersSafely swallows its own failures, and a push
    // fans out to every device of every recipient with retries and backoff.
    // Awaiting it put Google's latency inside the restaurant's tap for no benefit
    // -- nothing in the response depends on it.
    //
    // Guarded rather than returned early: the delivery dispatch below this block
    // must still run for a status nobody is pushed about, or riders stop being
    // offered orders entirely.
    if (notifyList.length > 0) void notifyOwnersSafely(
      notifyList,
      {
        title: title,
        body: body,
        image: "https://sohr.in/sohr-logo.jpg?v=2",
        data: {
          type: "order_status_update",
          orderId: order._id.toString(),
          orderMongoId: order._id?.toString?.() || "",
          orderStatus: String(orderStatus || ""),
          link: `/food/user/orders/${order._id?.toString?.() || ""}`,
        },
      },
    );
  } catch (err) {
    console.error("[DEBUG] Error emitting status update to restaurant:", err);
  }

  // Real-time: delivery request / ready notifications.
  try {
    const io = getIO();
    if (io) {
      // On accept (confirmed or preparing) -> request delivery partners via central logic
      if (
        (String(orderStatus) === "preparing" || String(orderStatus) === "confirmed") && 
        (String(from) !== "preparing" && String(from) !== "confirmed")
      ) {
        console.log(
          `[DEBUG] Order ${order._id.toString()} status changed to '${orderStatus}'. Triggering central delivery dispatch.`,
        );
        
        // Dispatch runs in the background, not inside the request.
        //
        // tryAutoAssign does a geo query over online riders, a Google Directions
        // call for the trip distance, and an FCM batch to every eligible rider.
        // Awaiting all of that is what made accepting an order take up to 2.7s,
        // which reads as an unresponsive button.
        //
        // Nothing in the response needs it: the restaurant is told its own status
        // changed, and the rider assignment that follows reaches every client over
        // the order_status_update socket event and the next refetch. The returned
        // order simply will not carry dispatch details yet, which is accurate --
        // at that instant no rider has been offered it.
        void tryAutoAssign(order._id).catch((err) => {
            console.error(`[DEBUG] Auto-assign in updateOrderStatusRestaurant failed:`, err);
        });
      }

            // When ready for pickup -> ping assigned delivery partner.
            if (String(orderStatus) === 'ready_for_pickup' && String(from) !== 'ready_for_pickup') {
                console.log(`[DEBUG] Order ${order._id.toString()} changed to 'ready_for_pickup'.`);
                const assignedId = order.dispatch?.deliveryPartnerId?.toString?.() || order.dispatch?.deliveryPartnerId;
                if (assignedId) {
                    console.log(`[DEBUG] Notifying assigned partner ${assignedId} that order is ready.`);
                    const restaurant = await FoodRestaurant.findById(order.restaurantId).select('restaurantName location addressLine1 area city state').lean();
                    const payload = buildDeliverySocketPayload(order, restaurant);
                    logger.info(
                      `[DeliveryDispatch] Emitting order_ready to ${rooms.delivery(assignedId)} for order ${order._id.toString()}`,
                    );
                    io.to(rooms.delivery(assignedId)).emit('order_ready', payload);
                } else {
                    console.log(`[DEBUG] Order ${order._id.toString()} is ready but no partner assigned.`);
                }
            }
        }
    } catch (err) {
        console.error('[DEBUG] Error in delivery notification logic:', err);
    }

    enqueueOrderEvent('restaurant_order_status_updated', {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        restaurantId,
        from,
        to: orderStatus
    });

    if (String(orderStatus).includes("cancel")) {
      try {
        await applyCancellationRefund(order, { cancelledBy: 'restaurant' });
      } catch (err) {
        console.error(`Automated refund failed for Order ${order._id.toString()} (Restaurant Cancel):`, err);
        order.payment.refund = { status: "failed", amount: order.pricing.total };
      }
      await order.save();
    }

    return normalizeOrderForClient(order);
}

/**
 * Manually re-trigger delivery partner search for a restaurant order.
 * Only allowed if status is preparing/ready and no partner has accepted yet.
 */
export async function resendDeliveryNotificationRestaurant(orderId, restaurantId) {
    return dispatchService.resendDeliveryNotificationRestaurant(orderId, restaurantId);
}

export async function resendDeliveryNotificationAdmin(orderId) {
    return dispatchService.resendDeliveryNotificationAdmin(orderId);
}

export async function getCurrentTripsDelivery(deliveryPartnerId) {
  return deliveryService.getCurrentTripsDelivery(deliveryPartnerId);
}

export async function getCurrentTripDelivery(deliveryPartnerId) {
  return deliveryService.getCurrentTripDelivery(deliveryPartnerId);
}

// ----- Delivery: available, accept, reject, status -----
export async function listOrdersAvailableDelivery(deliveryPartnerId, query) {
  return deliveryService.listOrdersAvailableDelivery(deliveryPartnerId, query);
}

export async function getOrderRouteForDelivery(orderId, deliveryPartnerId, query) {
  return deliveryService.getOrderRouteForDelivery(orderId, deliveryPartnerId, query);
}

export async function getOrderRouteForUser(orderId, userId, query) {
  return deliveryService.getOrderRouteForUser(orderId, userId, query);
}

export async function acceptOrderDelivery(orderId, deliveryPartnerId) {
  return deliveryService.acceptOrderDelivery(orderId, deliveryPartnerId);
}

export async function rejectOrderDelivery(orderId, deliveryPartnerId) {
  return deliveryService.rejectOrderDelivery(orderId, deliveryPartnerId);
}

export async function confirmReachedPickupDelivery(orderId, deliveryPartnerId) {
  return deliveryService.confirmReachedPickupDelivery(orderId, deliveryPartnerId);
}

/**
 * Slide to confirm pickup (Bill uploaded)
 */
export async function confirmPickupDelivery(
  orderId,
  deliveryPartnerId,
  billImageUrl,
) {
  return deliveryService.confirmPickupDelivery(
    orderId,
    deliveryPartnerId,
    billImageUrl,
  );
}

export async function confirmReachedDropDelivery(orderId, deliveryPartnerId) {
  return deliveryService.confirmReachedDropDelivery(orderId, deliveryPartnerId);
}

export async function verifyDropOtpDelivery(orderId, deliveryPartnerId, otp) {
  return deliveryService.verifyDropOtpDelivery(orderId, deliveryPartnerId, otp);
}

export async function completeDelivery(orderId, deliveryPartnerId, body = {}) {
  return deliveryService.completeDelivery(orderId, deliveryPartnerId, body);
}



export async function updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus) {
  return deliveryService.updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus);
}

// ----- COD QR collection -----
export async function createCollectQr(
  orderId,
  deliveryPartnerId,
  customerInfo = {},
) {
  return paymentService.createCollectQr(orderId, deliveryPartnerId, customerInfo);
}


export async function getPaymentStatus(orderId, deliveryPartnerId) {
  return paymentService.getPaymentStatus(orderId, deliveryPartnerId);
}

export async function switchToCash(orderId, deliveryPartnerId) {
  return paymentService.switchToCash(orderId, deliveryPartnerId);
}


// ----- Admin -----

function escapeAdminSearchRegex(value) {
  return String(value || '').slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appendAdminAndCondition(filter, condition) {
  if (!condition || Object.keys(condition).length === 0) return;
  if (!filter.$and) filter.$and = [];
  filter.$and.push(condition);
}

async function applyAdminOrderSearchFilter(filter, searchRaw) {
  const search = String(searchRaw || '').trim();
  if (!search) return;

  const escaped = escapeAdminSearchRegex(search);
  const phoneDigits = search.replace(/\D/g, '');
  const orConditions = [
    { orderId: { $regex: escaped, $options: 'i' } },
    { order_id: { $regex: escaped, $options: 'i' } },
    { customerName: { $regex: escaped, $options: 'i' } },
    { customerPhone: { $regex: escaped, $options: 'i' } },
  ];

  if (phoneDigits.length >= 4) {
    orConditions.push({ customerPhone: { $regex: phoneDigits } });
  }

  const matchingRestaurants = await FoodRestaurant.find({
    restaurantName: { $regex: escaped, $options: 'i' },
  })
    .select('_id')
    .lean();

  if (matchingRestaurants.length > 0) {
    orConditions.push({
      restaurantId: { $in: matchingRestaurants.map((row) => row._id) },
    });
  }

  appendAdminAndCondition(filter, { $or: orConditions });
}

function applyAdminPaymentStatusFilter(filter, paymentStatusRaw) {
  const paymentStatus = String(paymentStatusRaw || '').trim().toLowerCase();
  if (!paymentStatus) return;

  if (paymentStatus === 'paid') {
    appendAdminAndCondition(filter, {
      $or: [
        { 'payment.status': { $in: ['paid', 'authorized'] } },
        {
          $and: [
            { 'payment.method': 'cash' },
            { orderStatus: 'delivered' },
          ],
        },
        {
          $and: [
            { 'payment.method': 'wallet' },
            { 'payment.status': { $nin: ['failed', 'refunded', 'created', 'cod_pending', 'pending_qr'] } },
          ],
        },
      ],
    });
    return;
  }

  if (paymentStatus === 'pending') {
    appendAdminAndCondition(filter, {
      $or: [
        { 'payment.status': { $in: ['created', 'cod_pending', 'pending_qr'] } },
        {
          $and: [
            { 'payment.method': 'cash' },
            { orderStatus: { $ne: 'delivered' } },
          ],
        },
      ],
    });
    return;
  }

  if (paymentStatus === 'failed') {
    filter['payment.status'] = 'failed';
    return;
  }

  if (paymentStatus === 'refunded') {
    filter['payment.status'] = 'refunded';
  }
}

function applyAdminAmountFilter(filter, minAmountRaw, maxAmountRaw) {
  const minAmount = Number(minAmountRaw);
  const maxAmount = Number(maxAmountRaw);
  const totalFilter = {};

  if (Number.isFinite(minAmount) && minAmount >= 0) {
    totalFilter.$gte = minAmount;
  }
  if (Number.isFinite(maxAmount) && maxAmount >= 0) {
    totalFilter.$lte = maxAmount;
  }
  if (Object.keys(totalFilter).length > 0) {
    filter['pricing.total'] = totalFilter;
  }
}

export async function listOrdersAdmin(query) {
  await expireStalePendingPaymentOrders();

  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 2000);
  const skip = (page - 1) * limit;
  const filter = {};

  const rawStatus =
    typeof query.status === "string" ? query.status.trim().toLowerCase() : "";
  const cancelledBy =
    typeof query.cancelledBy === "string"
      ? query.cancelledBy.trim().toLowerCase()
      : "";
  const restaurantIdRaw =
    typeof query.restaurantId === "string" ? query.restaurantId.trim() : "";
  const zoneIdRaw =
    typeof query.zoneId === "string" ? query.zoneId.trim() : "";
  const startDateRaw =
    typeof query.startDate === "string" ? query.startDate.trim() : "";
  const endDateRaw =
    typeof query.endDate === "string" ? query.endDate.trim() : "";
  const searchRaw =
    typeof query.search === "string" ? query.search.trim() : "";
  const paymentStatusRaw =
    typeof query.paymentStatus === "string" ? query.paymentStatus.trim() : "";
  const minAmountRaw = query.minAmount;
  const maxAmountRaw = query.maxAmount;

  if (!rawStatus || rawStatus === "all") {
    filter.orderStatus = { $ne: "pending_payment" };
  }

  if (rawStatus && rawStatus !== "all") {
    const terminalCancelledStatuses = [
      "cancelled_by_user",
      "cancelled_by_restaurant",
      "cancelled_by_admin",
    ];

    switch (rawStatus) {
      case "pending":
        // Placed by customer; restaurant has not accepted yet.
        filter.orderStatus = "created";
        break;
      case "processing":
        // Active orders not delivered/cancelled, delivery partner not accepted yet.
        filter.orderStatus = {
          $nin: [
            "created",
            "delivered",
            "pending_payment",
            ...terminalCancelledStatuses,
          ],
        };
        filter.$or = [
          { "dispatch.status": { $ne: "accepted" } },
          { "dispatch.status": { $exists: false } },
          { dispatch: { $exists: false } },
        ];
        break;
      case "food-on-the-way":
        // Delivery partner accepted; not yet delivered.
        filter["dispatch.status"] = "accepted";
        filter.orderStatus = {
          $nin: ["delivered", ...terminalCancelledStatuses],
        };
        break;
      case "delivered":
        filter.orderStatus = "delivered";
        break;
      case "canceled":
      case "cancelled":
        filter.orderStatus = {
          $in: [
            "cancelled_by_user",
            "cancelled_by_restaurant",
            "cancelled_by_admin",
          ],
        };
        break;
      case "restaurant-cancelled":
        filter.orderStatus = "cancelled_by_restaurant";
        break;
      case "payment-failed":
        filter["payment.status"] = "failed";
        break;
      case "refunded":
        filter["payment.status"] = "refunded";
        break;
      case "offline-payments":
        filter["payment.method"] = "cash";
        filter.orderStatus = { $in: ["created", "confirmed", "delivered"] };
        break;
      default:
        break;
    }
  }

  if (cancelledBy) {
    if (cancelledBy === "restaurant") {
      filter.orderStatus = "cancelled_by_restaurant";
    } else if (cancelledBy === "user" || cancelledBy === "customer") {
      filter.orderStatus = "cancelled_by_user";
    }
  }

  if (restaurantIdRaw && mongoose.Types.ObjectId.isValid(restaurantIdRaw)) {
    filter.restaurantId = new mongoose.Types.ObjectId(restaurantIdRaw);
  }

  if (zoneIdRaw && mongoose.Types.ObjectId.isValid(zoneIdRaw)) {
    const zoneRestaurantIds = await FoodRestaurant.find({
      zoneId: new mongoose.Types.ObjectId(zoneIdRaw),
    }).distinct("_id");
    if (filter.restaurantId instanceof mongoose.Types.ObjectId) {
      filter.restaurantId = {
        $in: zoneRestaurantIds.filter(
          (id) => String(id) === String(filter.restaurantId),
        ),
      };
    } else {
      filter.restaurantId = { $in: zoneRestaurantIds };
    }
  }

  if (startDateRaw || endDateRaw) {
    const createdAt = {};
    const start = startDateRaw ? new Date(startDateRaw) : null;
    const end = endDateRaw ? new Date(endDateRaw) : null;
    if (start && !Number.isNaN(start.getTime())) {
      createdAt.$gte = start;
    }
    if (end && !Number.isNaN(end.getTime())) {
      end.setHours(23, 59, 59, 999);
      createdAt.$lte = end;
    }
    if (Object.keys(createdAt).length > 0) {
      filter.createdAt = createdAt;
    }
  }

  await applyAdminOrderSearchFilter(filter, searchRaw);
  applyAdminPaymentStatusFilter(filter, paymentStatusRaw);
  applyAdminAmountFilter(filter, minAmountRaw, maxAmountRaw);

  const [docs, total] = await Promise.all([
    FoodOrder.find(filter)
      .select("+deliveryOtp")
      .populate("userId", "name phone email")
      .populate("restaurantId", "restaurantName area city ownerPhone zoneId")
      .populate("dispatch.deliveryPartnerId", "name fullName phone phoneNumber rating totalRatings profilePhoto vehicleType vehicleName vehicleNumber totalDeliveries")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FoodOrder.countDocuments(filter),
  ]);
  const paginated = buildPaginatedResult({ docs: docs.map(d => normalizeOrderForClient(d)), total, page, limit });
  return { ...paginated, orders: paginated.data };
}

/** Restaurant fields buildDeliverySocketPayload reads for the pickup half of the offer. */
const OFFER_RESTAURANT_FIELDS =
  'restaurantName location addressLine1 area city state phone ownerPhone coverImage coverImages galleryImages landmark zoneId';

/**
 * Order details the admin edits on the Assign dialog before the offer goes out.
 *
 * These all map onto fields the order already has — the rider payload is built from
 * them, so correcting an address or a phone here is what the rider actually receives.
 * Only keys the admin actually sent are touched; a blank field must not wipe what the
 * order already knows.
 */
const roundMoney = (n) => Math.round(Number(n || 0) * 100) / 100;

/** GST % from Fee Settings (admin panel), 0 when unset. */
async function currentGstRate() {
  try {
    const rate = Number((await loadActiveFeeSettings())?.gstRate);
    return Number.isFinite(rate) && rate > 0 ? Math.min(rate, 100) : 0;
  } catch {
    return 0;
  }
}

/**
 * Payment status for a method: collect-at-door methods (cash, or online via the rider's
 * QR) start unpaid; "already paid online" / wallet are paid. An order that was already
 * collected stays paid.
 */
function paymentStatusFor(method, currentStatus) {
  if (method === 'cash' || method === 'razorpay_qr') {
    return currentStatus === 'paid' ? 'paid' : 'cod_pending';
  }
  return 'paid';
}

function applyAdminOrderDetails(order, details) {
  if (!details || typeof details !== 'object') return;

  const set = (value) => value !== undefined && value !== null && String(value).trim() !== '';

  if (set(details.customerName)) order.customerName = String(details.customerName).trim();
  if (set(details.customerPhone)) order.customerPhone = String(details.customerPhone).trim();
  if (details.note !== undefined) order.note = String(details.note || '');
  if (details.deliveryInstructions !== undefined) {
    order.deliveryInstructions = String(details.deliveryInstructions || '');
  }

  const addressPatch = details.address || {};
  if (Object.keys(addressPatch).length > 0) {
    const current = order.deliveryAddress?.toObject
      ? order.deliveryAddress.toObject()
      : { ...(order.deliveryAddress || {}) };
    const merged = { ...current };
    for (const [key, value] of Object.entries(addressPatch)) {
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        merged[key] = value;
      }
    }
    if (set(details.customerName)) {
      merged.name = String(details.customerName).trim();
      merged.fullName = String(details.customerName).trim();
    }
    if (set(details.customerPhone)) merged.phone = String(details.customerPhone).trim();
    order.deliveryAddress = normalizeDeliveryAddress(merged);
  }

  // "Amount to collect" in the assign dialog is the final bill, GST included. When it
  // changes, split it back into pre-GST amount + GST at the order's rate, and keep the
  // item subtotal so the difference shows as discount / delivery charge.
  const amount = Number(details.amount);
  const currentPricing = order.pricing?.toObject ? order.pricing.toObject() : { ...(order.pricing || {}) };
  if (Number.isFinite(amount) && amount > 0 && roundMoney(amount) !== roundMoney(currentPricing.total)) {
    const rate = Number(currentPricing.gstRate) || 0;
    const preTax = rate > 0 ? roundMoney(amount / (1 + rate / 100)) : roundMoney(amount);
    const subtotal = Number(currentPricing.subtotal) || preTax;
    order.pricing = {
      ...currentPricing,
      subtotal,
      tax: roundMoney(amount - preTax),
      discount: subtotal > preTax ? roundMoney(subtotal - preTax) : 0,
      deliveryFee: preTax > subtotal ? roundMoney(preTax - subtotal) : 0,
      total: roundMoney(amount),
    };
    if (order.payment) order.payment.amountDue = roundMoney(amount);
  }

  if (set(details.paymentMethod)) {
    const method = String(details.paymentMethod).trim();
    const current = order.payment?.toObject ? order.payment.toObject() : order.payment || {};
    order.payment = {
      ...current,
      method,
      status: paymentStatusFor(method, current.status),
    };
  }

  const riderEarning = Number(details.riderEarning);
  if (Number.isFinite(riderEarning) && riderEarning >= 0) {
    order.riderEarning = riderEarning;
  }
}

/**
 * Hand one specific rider the order.
 *
 * Same two channels the broadcast uses (socket for a foregrounded app, FCM for a
 * locked or killed one) but addressed to a single room. The rider's accept endpoint
 * already recognises a direct assignment, so nothing on their side changes.
 */
async function sendOrderOfferToPartner(order, deliveryPartnerId) {
  const restaurant = await FoodRestaurant.findById(order.restaurantId)
    .select(OFFER_RESTAURANT_FIELDS)
    .lean();
  const payload = buildDeliverySocketPayload(order, restaurant);
  const acceptanceDeadlineAt = new Date(
    Date.now() + dispatchService.DRIVER_ACCEPT_WINDOW_MS,
  );

  try {
    const io = getIO();
    if (io) {
      io.to(rooms.delivery(deliveryPartnerId)).emit('new_order', {
        ...payload,
        acceptanceDeadlineAt,
        assignedByAdmin: true,
      });
    }
  } catch (err) {
    logger.warn(`Admin assign socket emit failed: ${err?.message || err}`);
  }

  try {
    await notifyOwnersActionableAlert(
      [{ ownerType: 'DELIVERY_PARTNER', ownerId: deliveryPartnerId }],
      {
        title: 'New order assigned to you!',
        body: `Order #${order.order_id || order._id} has been assigned to you. Tap to accept.`,
        // Tag and channel id are the contract with the rider app's fcm_service —
        // change one and you must change the other.
        androidTag: `order_${order._id.toString()}`,
        androidChannelId: 'incoming_orders_channel_v3',
        data: dispatchService.buildIncomingOrderPushData(order, payload, acceptanceDeadlineAt),
      },
    );
  } catch (err) {
    logger.warn(`Admin assign push failed for order ${order._id}: ${err?.message || err}`);
  }

  // Ignored offers must come back to the admin rather than sit assigned forever.
  // processDispatchTimeout returns admin-assigned orders to the admin, never to the
  // broadcast hunt.
  void addOrderJob(
    {
      action: 'DISPATCH_TIMEOUT_CHECK',
      orderMongoId: order._id.toString(),
      orderId: order._id.toString(),
      partnerId: String(deliveryPartnerId),
    },
    { delay: dispatchService.DRIVER_ACCEPT_WINDOW_MS },
  ).catch((err) => {
    logger.warn(`Admin assign timeout check enqueue failed: ${err?.message || err}`);
  });
}

export async function assignDeliveryPartnerAdmin(orderId, dto, adminId) {
  const deliveryPartnerId = String(dto?.deliveryPartnerId || '').trim();
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const order = await FoodOrder.findOne(identity);
  if (!order) throw new NotFoundError('Order not found');
  if (order.dispatch?.status === 'accepted')
    throw new ValidationError('Order already accepted by partner');

  const partner = await FoodDeliveryPartner.findById(deliveryPartnerId)
    .select('status name')
    .lean();
  if (!partner || partner.status !== 'approved')
    throw new ValidationError('Delivery partner not available');

  // No "already busy" check here on purpose: an admin may batch several orders onto
  // one rider, and the rider's accept endpoint allows admin-assigned orders through
  // even while another trip is in progress.

  const details = dto?.orderDetails ? { ...dto.orderDetails } : undefined;
  if (details?.locationLink) {
    const linkInfo = await resolveMapsLink(details.locationLink);
    details.address = {
      ...(details.address || {}),
      locationLink: linkInfo.link,
      ...(linkInfo.lat != null ? { latitude: linkInfo.lat, longitude: linkInfo.lng } : {}),
    };
  }
  applyAdminOrderDetails(order, details);

  const now = new Date();
  order.dispatch.status = 'assigned';
  order.dispatch.assignedBy = 'ADMIN';
  order.dispatch.deliveryPartnerId = new mongoose.Types.ObjectId(deliveryPartnerId);
  order.dispatch.assignedAt = now;
  order.dispatch.acceptedAt = undefined;
  order.dispatch.offeredTo.push({ partnerId: deliveryPartnerId, at: now, action: 'offered' });

  pushStatusHistory(order, {
    byRole: 'ADMIN',
    byId: adminId,
    from: order.orderStatus,
    to: order.orderStatus,
    note: `Delivery partner assigned by admin${partner.name ? `: ${partner.name}` : ''}`,
  });
  await order.save();

  await sendOrderOfferToPartner(order, deliveryPartnerId);

  return normalizeOrderForClient(order);
}

/**
 * Order taken over WhatsApp and typed in by the admin.
 *
 * No cart, no menu lookup, no pricing engine: the admin already agreed a total with
 * the customer. It still has to be a real FoodOrder so every downstream path (rider
 * offer, tracking, earnings, cash-in-hand, reports) keeps working unchanged, which
 * means satisfying the schema's required userId/restaurantId:
 *  - userId  — findOrCreateUserByPhone on the customer's WhatsApp number, the same
 *              helper OTP login uses. Beats loosening the schema, which every
 *              populate/room/aggregation in the codebase assumes is set.
 *  - restaurantId — the admin picks the pickup point; the rider offer is built from
 *              its name, address and coordinates.
 *
 * Created straight into 'confirmed' (there is no restaurant app in this flow) and
 * marked assignedBy ADMIN so auto-dispatch never broadcasts it — it waits for the
 * admin to pick a rider.
 */
/**
 * Order lines for a WhatsApp order.
 *
 * Menu items (with itemId) are re-read from the restaurant's own menu so the saved
 * name, price and veg flag always match it; an id from another restaurant or a deleted
 * item is refused. Custom lines keep the name and price the admin typed. The older
 * free-text `items` form still works and becomes a single line at the agreed total.
 */
async function buildManualOrderItems(dto, restaurantId, amount) {
  const lines = Array.isArray(dto.lineItems) ? dto.lineItems : [];
  if (!lines.length) {
    return [{ itemId: 'manual', name: String(dto.items || '').trim(), price: amount, quantity: 1 }];
  }

  const menuIds = [...new Set(lines.filter((l) => l.itemId).map((l) => String(l.itemId)))];
  const menuItems = menuIds.length
    ? await FoodItem.find({ _id: { $in: menuIds }, restaurantId })
        .select('name price foodType image')
        .lean()
    : [];
  const byId = new Map(menuItems.map((item) => [String(item._id), item]));
  const missing = menuIds.filter((id) => !byId.has(id));
  if (missing.length) {
    throw new ValidationError('Some items are not on this restaurant\'s menu any more. Remove them and try again.');
  }

  return lines.map((line) => {
    const menuItem = line.itemId ? byId.get(String(line.itemId)) : null;
    return menuItem
      ? {
          itemId: String(menuItem._id),
          name: menuItem.name,
          price: Number(menuItem.price) || 0,
          quantity: line.quantity,
          isVeg: menuItem.foodType !== 'Non-Veg',
          image: menuItem.image || '',
        }
      : {
          itemId: 'custom',
          name: line.name,
          price: Number(line.price) || 0,
          quantity: line.quantity,
        };
  });
}

export async function createManualOrderAdmin(dto, adminId) {
  const restaurantId = toObjectId(dto.restaurantId, 'Restaurant ID');
  const restaurant = await FoodRestaurant.findById(restaurantId)
    .select(OFFER_RESTAURANT_FIELDS)
    .lean();
  if (!restaurant) throw new NotFoundError('Restaurant not found');

  // Optional rider chosen in the same form. Checked up front so a bad pick fails the
  // request instead of leaving behind an order that was created but never assigned.
  const deliveryPartnerId = String(dto.deliveryPartnerId || '').trim();
  if (deliveryPartnerId) {
    if (!mongoose.isValidObjectId(deliveryPartnerId)) {
      throw new ValidationError('Invalid delivery partner');
    }
    const partner = await FoodDeliveryPartner.findById(deliveryPartnerId).select('status').lean();
    if (!partner || partner.status !== 'approved') {
      throw new ValidationError('Delivery partner not available');
    }
  }

  const broadcastToNearby = !deliveryPartnerId && dto.dispatchMode === 'nearby';

  const customerPhone = String(dto.customerPhone).trim();
  const customerName = String(dto.customerName || '').trim();
  const user = await findOrCreateUserByPhone({ phone: customerPhone });

  // The customer's shared Google Maps link doubles as the delivery pin when it carries
  // coordinates: the rider gets a map marker, trip distance and distance-based payout.
  const linkInfo = await resolveMapsLink(dto.locationLink);

  const deliveryAddress = normalizeDeliveryAddress({
    label: 'Home',
    name: customerName,
    fullName: customerName,
    street: String(dto.address.street).trim(),
    additionalDetails: String(dto.address.additionalDetails || '').trim(),
    city: String(dto.address.city).trim(),
    state: String(dto.address.state).trim(),
    zipCode: String(dto.address.zipCode || '').trim(),
    phone: customerPhone,
    latitude: dto.address.latitude ?? linkInfo.lat ?? undefined,
    longitude: dto.address.longitude ?? linkInfo.lng ?? undefined,
    locationLink: linkInfo.link,
  });

  const amount = Math.round(Number(dto.amount) * 100) / 100;
  const method = String(dto.paymentMethod || 'cash');
  const orderItems = await buildManualOrderItems(dto, restaurantId, amount);
  const itemsTotal =
    Math.round(orderItems.reduce((sum, line) => sum + line.price * line.quantity, 0) * 100) / 100;
  // The admin agrees the final total with the customer: below the item total is a
  // discount, above it is a delivery charge. Either way pricing still adds up.
  // GST (Fee Settings → GST rate, e.g. 5%) is charged on the agreed amount, rounded to
  // the rupee like the customer app, and added to the bill the rider collects.
  // With amountIncludesGst the admin typed the final bill: GST is taken out of it
  // (amount = base + base*rate) instead of added on top, so the customer pays exactly
  // what was agreed on WhatsApp.
  const gstRate = await currentGstRate();
  const includesGst = dto.amountIncludesGst === true;
  const tax = includesGst
    ? Math.round(amount - amount / (1 + gstRate / 100))
    : Math.round((amount * gstRate) / 100);
  const baseAmount = includesGst ? roundMoney(amount - tax) : amount;
  const pricing = {
    subtotal: itemsTotal,
    discount: itemsTotal > baseAmount ? roundMoney(itemsTotal - baseAmount) : 0,
    deliveryFee: baseAmount > itemsTotal ? roundMoney(baseAmount - itemsTotal) : 0,
    tax,
    gstRate,
    total: roundMoney(baseAmount + tax),
    currency: 'INR',
    distanceKm: null,
    roadDistanceKm: null,
  };

  // Distance is best-effort: it only exists when the admin pinned coordinates, and a
  // missing one must not block the order — it costs the rider the km readout and the
  // distance-based earning, nothing more.
  let distanceKm = null;
  try {
    distanceKm = await getDeliveryDistanceKm(restaurant, deliveryAddress);
  } catch (err) {
    logger.warn(`Manual order distance lookup failed: ${err?.message || err}`);
  }
  if (Number.isFinite(Number(distanceKm))) {
    distanceKm = Number(Number(distanceKm).toFixed(2));
    pricing.distanceKm = distanceKm;
    pricing.roadDistanceKm = distanceKm;
  } else {
    distanceKm = null;
  }

  let riderEarning = Number(dto.riderEarning);
  if (!Number.isFinite(riderEarning) || riderEarning < 0) {
    try {
      riderEarning = Number(calculateRiderEarning(await loadActiveFeeSettings(), distanceKm)) || 0;
    } catch (err) {
      logger.warn(`Manual order rider earning calculation failed: ${err?.message || err}`);
      riderEarning = 0;
    }
  }

  const order = new FoodOrder({
    userId: user._id,
    restaurantId,
    zoneId: restaurant.zoneId || undefined,
    items: orderItems,
    deliveryAddress,
    customerName,
    customerPhone,
    pricing,
    payment: {
      method,
      // Cash and "online at the door" are collected by the rider; only "already paid
      // online" / wallet orders start as paid.
      status: paymentStatusFor(method),
      amountDue: pricing.total,
    },
    orderStatus: 'confirmed',
    dispatch: { status: 'unassigned', assignedBy: broadcastToNearby ? 'AUTO' : 'ADMIN' },
    statusHistory: [
      {
        at: new Date(),
        byRole: 'ADMIN',
        byId: adminId,
        from: '',
        to: 'confirmed',
        note: 'Order received over WhatsApp and created by admin',
      },
    ],
    note: String(dto.note || ''),
    deliveryInstructions: String(dto.deliveryInstructions || ''),
    riderEarning,
  });

  await order.save();
  logger.info(`Manual order ${order.order_id || order._id} created by admin ${adminId}`);

  if (deliveryPartnerId) {
    return assignDeliveryPartnerAdmin(order._id.toString(), { deliveryPartnerId }, adminId);
  }

  if (broadcastToNearby) {
    // Same background hunt as customer-app orders: offers go to every online rider
    // near the restaurant, widening the radius each round until one accepts.
    void dispatchService.tryAutoAssign(order._id).catch((err) => {
      logger.warn(`Manual order ${order._id} auto-dispatch failed: ${err?.message || err}`);
    });
  }

  return normalizeOrderForClient(order);
}

export async function deleteOrderAdmin(orderId, adminId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError("Order id required");

  const order = await FoodOrder.findOne(identity).lean();
  if (!order) throw new NotFoundError("Order not found");

  // Keep support tickets but detach deleted order reference.
  await Promise.all([
    FoodSupportTicket.updateMany(
      { orderId: order._id },
      { $set: { orderId: null } },
    ),
    FoodTransaction.deleteOne({
      $or: [{ orderId: order._id }, { orderReadableId: String(order._id.toString()) }],
    }),
    FoodOrder.deleteOne({ _id: order._id }),
  ]);

  // Remove realtime tracking node if present.
  try {
    const db = getFirebaseDB();
    if (db && order?.orderId) {
      await db.ref(`active_orders/${order._id.toString()}`).remove();
    }
  } catch (err) {
    logger.warn(`Delete order firebase cleanup failed: ${err?.message || err}`);
  }

  // Notify connected apps so stale UI entries can disappear without refresh.
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: String(order._id),
        orderId: String(order._id.toString() || ""),
        deletedBy: "ADMIN",
        adminId: adminId ? String(adminId) : null,
      };

      if (order.userId) io.to(rooms.user(order.userId)).emit("order_deleted", payload);
      if (order.restaurantId) io.to(rooms.restaurant(order.restaurantId)).emit("order_deleted", payload);
      if (order.dispatch?.deliveryPartnerId) {
        io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_deleted", payload);
      }
    }
  } catch (err) {
    logger.warn(`Delete order socket emit failed: ${err?.message || err}`);
  }

  enqueueOrderEvent("order_deleted_by_admin", {
    orderMongoId: String(order._id),
    orderId: String(order._id.toString() || ""),
    adminId: adminId ? String(adminId) : null,
  });

  return {
    deleted: true,
    orderId: String(order._id.toString() || ""),
    orderMongoId: String(order._id),
  };
}

export async function updateOrderStatusAdmin(orderId, orderStatus, note = "", adminId) {
    const identity = buildOrderIdentityFilter(orderId);
    let order = await FoodOrder.findOne(identity);
    if (!order) throw new NotFoundError("Order not found");

    if (!Object.prototype.hasOwnProperty.call(STATUS_PRIORITY, String(orderStatus))) {
        throw new ValidationError(`Invalid order status: ${orderStatus}`);
    }
    if (!isStatusAdvance(order.orderStatus, orderStatus)) {
        throw new ValidationError(
            `Cannot change order status from '${order.orderStatus}' to '${orderStatus}'`,
        );
    }

    const from = order.orderStatus;
    order.orderStatus = orderStatus;

    const normalizedPaymentMethod = String(order.payment?.method || "cash").toLowerCase();
    const prevPaymentStatus = String(order.payment?.status || "cod_pending").toLowerCase();
    if (String(orderStatus) === "delivered" && normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending") {
        // Keep payment state consistent for COD if delivery is completed by admin override.
        order.payment.status = "paid";
    }

    pushStatusHistory(order, {
        byRole: "ADMIN",
        byId: adminId,
        from,
        to: orderStatus,
        note: note || "Status updated by admin",
    });

    if (String(orderStatus).includes("cancel")) {
        try {
            await applyCancellationRefund(order, { cancelledBy: 'admin' });
        } catch (err) {
            logger.warn(`Admin cancellation refund failed for order ${order._id}: ${err?.message || err}`);
            order.payment.refund = { status: "failed", amount: order.pricing?.total || 0 };
        }
    }

    await order.save();

    if (String(orderStatus) === "delivered") {
        try {
            const ledgerKind =
                normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending"
                    ? "cod_marked_paid_on_delivery"
                    : "payment_snapshot_sync";
            await foodTransactionService.updateTransactionStatus(order._id, ledgerKind, {
                status: "captured",
                recordedByRole: "ADMIN",
                recordedById: adminId,
                note: `Delivery completed from admin flow. Prev payment status: ${prevPaymentStatus}`,
            });
        } catch (err) {
            logger.warn(`updateOrderStatusAdmin delivered transaction sync failed: ${err?.message || err}`);
        }
    }

    // Notify all relevant parties
    const notifyList = [
        { ownerType: "USER", ownerId: order.userId },
        { ownerType: "RESTAURANT", ownerId: order.restaurantId },
    ];
    if (order.dispatch?.deliveryPartnerId) {
        notifyList.push({ ownerType: "DELIVERY_PARTNER", ownerId: order.dispatch.deliveryPartnerId });
    }

    let title = `Order Status Updated 📋`;
    let body = `Order #${order.order_id || order._id} status changed to ${String(orderStatus).replace(/_/g, " ")} by support.`;

    if (orderStatus === "confirmed") {
        title = "Order Accepted! 🧑‍🍳";
        body = "The order has been accepted and is starting to be prepared.";
    } else if (orderStatus === "preparing") {
        title = "Food is being prepared! 🍳";
        body = "Your food is currently being prepared by the restaurant.";
    } else if (orderStatus === "ready_for_pickup") {
        title = "Food is ready! 🛍️";
        body = "Your order is ready and waiting to be picked up.";
    } else if (String(orderStatus).includes("cancel")) {
        title = "Order Cancelled ❌";
        body = (note && String(note).trim()) ? note : `Unfortunately, your order has been cancelled by support.`;
    }

    await notifyOwnersSafely(notifyList, {
        title,
        body,
        data: {
            type: "order_status_update",
            orderId: order._id.toString(),
            orderStatus: String(orderStatus || ""),
        }
    });

    // Real-time update
    try {
        const io = getIO();
        if (io) {
            const payload = {
                orderMongoId: order._id.toString(),
                orderId: order._id.toString(),
                orderStatus: order.orderStatus,
                message: body,
                title: title,
                note: order.note || "",
        statusNote: note || "",
            };
            io.to(rooms.user(order.userId)).emit("order_status_update", payload);
            io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", payload);
            if (order.dispatch?.deliveryPartnerId) {
                io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_status_update", payload);
            }

            // On accept (confirmed or preparing) -> request delivery partners via central logic
            if (
                (String(orderStatus) === "preparing" || String(orderStatus) === "confirmed") && 
                (String(from) !== "preparing" && String(from) !== "confirmed")
            ) {
                console.log(
                    `[DEBUG] Order ${order._id.toString()} status changed to '${orderStatus}' by Admin. Triggering central delivery dispatch.`,
                );
                
                try {
                    await tryAutoAssign(order._id);
                    // Refresh local order state after assignment search
                    order = await FoodOrder.findById(order._id); 
                } catch (err) {
                    console.error(`[DEBUG] Auto-assign in updateOrderStatusAdmin failed:`, err);
                }
            }
        }
    } catch (err) {
        logger.warn(`Admin status update socket emit failed: ${err?.message || err}`);
    }

    return normalizeOrderForClient(order);
}

export async function markOrderDeliveredAdmin(orderId, adminId, note = "") {
    const identity = buildOrderIdentityFilter(orderId);
    const order = await FoodOrder.findOne(identity);
    if (!order) throw new NotFoundError("Order not found");

    const from = String(order.orderStatus || "");
    if (from === "delivered") {
        throw new ValidationError("Order is already delivered");
    }
    if (from.includes("cancel") || from === "pending_payment") {
        throw new ValidationError(`Cannot mark order as delivered from status '${from}'`);
    }

    const normalizedPaymentMethod = String(order.payment?.method || "cash").toLowerCase();
    const prevPaymentStatus = String(order.payment?.status || "cod_pending").toLowerCase();

    order.orderStatus = "delivered";
    order.deliveryState = {
        ...(order.deliveryState?.toObject?.() || order.deliveryState || {}),
        currentPhase: "delivered",
        status: "delivered",
        deliveredAt: order.deliveryState?.deliveredAt || new Date(),
    };

    if (normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending") {
        order.payment.status = "paid";
    }

    pushStatusHistory(order, {
        byRole: "ADMIN",
        byId: adminId,
        from,
        to: "delivered",
        note: note || "Order marked as delivered by admin",
    });

    await order.save();

    try {
        const ledgerKind =
            normalizedPaymentMethod === "cash" && prevPaymentStatus === "cod_pending"
                ? "cod_marked_paid_on_delivery"
                : "payment_snapshot_sync";
        await foodTransactionService.updateTransactionStatus(order._id, ledgerKind, {
            status: "captured",
            recordedByRole: "ADMIN",
            recordedById: adminId,
            note: `Delivery completed by admin override. Prev payment status: ${prevPaymentStatus}`,
        });
    } catch (err) {
        logger.warn(`markOrderDeliveredAdmin transaction sync failed: ${err?.message || err}`);
    }

    runPostDeliveryHooks(order._id);

    const orderLabel = order.order_id || order._id?.toString?.() || "";
    const notifyList = [
        { ownerType: "USER", ownerId: order.userId },
        { ownerType: "RESTAURANT", ownerId: order.restaurantId },
    ];
    if (order.dispatch?.deliveryPartnerId) {
        notifyList.push({ ownerType: "DELIVERY_PARTNER", ownerId: order.dispatch.deliveryPartnerId });
    }

    await notifyOwnersSafely(notifyList, {
        title: "Order Delivered! 🎉",
        body: `Order #${orderLabel} has been marked as delivered by support.`,
        data: {
            type: "order_status_update",
            orderId: order._id.toString(),
            orderStatus: "delivered",
        },
    });

    try {
        const io = getIO();
        if (io) {
            const payload = {
                orderMongoId: order._id.toString(),
                orderId: order._id.toString(),
                orderStatus: "delivered",
                deliveryState: order.deliveryState,
                message: `Order #${orderLabel} marked as delivered by admin.`,
                title: "Order Delivered! 🎉",
            };
            io.to(rooms.user(order.userId)).emit("order_status_update", payload);
            io.to(rooms.restaurant(order.restaurantId)).emit("order_status_update", payload);
            if (order.dispatch?.deliveryPartnerId) {
                io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_status_update", payload);
                io.to(rooms.delivery(order.dispatch.deliveryPartnerId)).emit("order_completed", payload);
            }
        }
    } catch (err) {
        logger.warn(`markOrderDeliveredAdmin socket emit failed: ${err?.message || err}`);
    }

    enqueueOrderEvent("delivery_completed", {
        orderMongoId: order._id?.toString?.(),
        orderId: order._id.toString(),
        adminId: adminId ? String(adminId) : null,
        payMethod: normalizedPaymentMethod,
        prevPayStatus: prevPaymentStatus,
        paymentStatus: order.payment?.status,
        source: "admin_override",
    });

    return normalizeOrderForClient(order);
}

export async function processRefundAdmin(orderId, amount, adminId) {
    const identity = buildOrderIdentityFilter(orderId);
    let order = await FoodOrder.findOne(identity);
    if (!order) throw new NotFoundError("Order not found");

    const currentPaymentStatus = String(order.payment?.status || "").toLowerCase();

    if (currentPaymentStatus === "refunded") {
        throw new ValidationError("Order is already refunded");
    }

    const refundAmount = Number(amount) || order.pricing?.total || 0;
    if (refundAmount <= 0) throw new ValidationError("Invalid refund amount");

    const refundResult = await applyCancellationRefund(order, {
        cancelledBy: 'admin',
        refundAmount,
    });

    if (!refundResult.processed) {
        if (order.isModified()) {
            await order.save();
        }
        if (refundResult.reason === 'cash_payment') {
            throw new ValidationError('Cash on Delivery orders do not require a refund');
        }
        throw new Error('Refund processing failed');
    }

    // Refunded order no longer earns the referrer a commission.
    runRefundHooks(order._id, 'admin_refund');

    await order.save();

    try {
        await foodTransactionService.updateTransactionStatus(order._id, order.orderStatus, {
            status: 'refunded',
            note: `Refund of ₹${refundAmount} processed by admin`,
            recordedByRole: 'ADMIN',
            recordedById: adminId
        });
    } catch (err) {
        logger.warn(`Admin refund transaction sync failed: ${err?.message || err}`);
    }

    return { success: true, order: normalizeOrderForClient(order) };
}
