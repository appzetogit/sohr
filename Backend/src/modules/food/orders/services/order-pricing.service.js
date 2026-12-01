import mongoose from 'mongoose';
import { FoodOrder } from '../models/order.model.js';
import { FoodRestaurant } from '../../restaurant/models/restaurant.model.js';
import { FoodFeeSettings } from '../../admin/models/feeSettings.model.js';
import { FoodOffer } from '../../admin/models/offer.model.js';
import { FoodOfferUsage } from '../../admin/models/offerUsage.model.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import {
  calculateDistanceKm,
  normalizeDeliveryAddress,
  normalizeRestaurantLocation,
  parseGeoPoint,
} from '../../shared/geo.utils.js';
import { fetchDrivingRoute } from '../utils/googleMaps.js';
import { attachOutletTimingsToRestaurants } from '../../restaurant/services/outletTimings.service.js';
import { getRestaurantAvailabilityStatus } from '../../restaurant/helpers/restaurantAvailability.helper.js';
import { resolveOrderCartItems } from '../helpers/order-cart-items.helper.js';
import { goLiveBlockReason } from '../../merchant/services/kyc.service.js';
import { checkInsideHotel } from '../../merchant/services/hotel.service.js';
import { getMerchantProgramSettings } from '../../merchant/services/programSettings.service.js';

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * GST on the delivery fee, at the rate the admin configured.
 *
 * This used to be a hardcoded 18% that nothing exposed and no one could switch
 * off — it was folded silently into the total, so customers paid it without a
 * line item ever naming it. It is now `deliveryFeeGstRate` in the fee settings
 * alongside the item GST rate, and unset means not charged.
 */
export function resolveDeliveryFeeGstRate(feeSettings = {}) {
  const rate = Number(feeSettings.deliveryFeeGstRate);
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

export function computeDeliveryFeeGst(deliveryFee, ratePercent = 0) {
  const base = Math.max(0, Number(deliveryFee) || 0);
  const rate = Number(ratePercent);
  if (base <= 0 || !Number.isFinite(rate) || rate <= 0) return 0;
  return round2((base * rate) / 100);
}

const applyDeliveryModePricing = (pricing, deliveryMode, quickSurcharge = 0) => {
  const surcharge = Math.max(0, Number(quickSurcharge) || 0);
  const mode = deliveryMode === 'quick' ? 'quick' : 'basic';
  if (mode !== 'quick' || surcharge <= 0) {
    return {
      ...pricing,
      deliveryMode: mode,
      quickDeliveryFee: 0,
    };
  }
  const platformFee = round2((Number(pricing.platformFee) || 0) + surcharge);
  const total = round2((Number(pricing.total) || 0) + surcharge);
  return {
    ...pricing,
    platformFee,
    total,
    deliveryMode: mode,
    quickDeliveryFee: surcharge,
  };
};

export async function loadRestaurantForOrdering(restaurantId) {
  if (!restaurantId || !mongoose.Types.ObjectId.isValid(String(restaurantId))) {
    throw new ValidationError('Restaurant not found');
  }

  const doc = await FoodRestaurant.findById(restaurantId)
    .select(
      'status restaurantName addressLine1 area city state pincode zoneId location isAcceptingOrders outsideHoursOverride openingTime closingTime openDays deliveryTimings isActive kyc.status',
    )
    .lean();

  if (!doc) throw new ValidationError('Restaurant not found');
  if (doc.status !== 'approved') throw new ValidationError('Restaurant not available');
  // Admin can require merchant verification before a restaurant takes orders.
  const kycBlock = await goLiveBlockReason(doc);
  if (kycBlock) throw new ValidationError(kycBlock);

  const [withTimings] = await attachOutletTimingsToRestaurants([doc], {
    useDefaults: false,
  });
  if (withTimings?.location) {
    withTimings.location = normalizeRestaurantLocation(withTimings.location);
  }
  return withTimings;
}

export function assertRestaurantOpenForOrdering(restaurant, at = new Date()) {
  const availability = getRestaurantAvailabilityStatus(restaurant, at);
  if (availability.isOpen) return availability;

  if (availability.reason === 'not-accepting-orders') {
    throw new ValidationError('Restaurant is currently offline. Please try again later.');
  }

  throw new ValidationError('Restaurant is currently closed. Please try again later.');
}

/**
 * Single source of truth for restaurant ↔ customer trip distance.
 * Prefer Google driving/road km (matches delivery partner Rest→User UI);
 * fall back to Haversine when Directions is unavailable.
 */
export async function getDeliveryDistanceKm(restaurant, deliveryAddress) {
  const straightLineKm = calculateDistanceKm(restaurant, deliveryAddress);

  const restaurantPoint = parseGeoPoint(restaurant);
  const customerPoint = parseGeoPoint(deliveryAddress);
  if (!restaurantPoint || !customerPoint) {
    return straightLineKm;
  }

  try {
    const route = await fetchDrivingRoute(
      { lat: restaurantPoint.lat, lng: restaurantPoint.lng },
      { lat: customerPoint.lat, lng: customerPoint.lng },
    );
    if (route?.distanceKm != null && Number.isFinite(Number(route.distanceKm))) {
      return Number(route.distanceKm);
    }
  } catch {
    // Fall through to Haversine.
  }

  return straightLineKm;
}

// Single money-rounding rule (2 decimals) so preview and charged totals always match.

const deliveryFeeBands = (feeSettings = {}) =>
  (Array.isArray(feeSettings.deliveryFeeRanges) ? feeSettings.deliveryFeeRanges : []).filter(
    (range) => Number.isFinite(Number(range?.fee)) && Number(range.fee) >= 0,
  );

/**
 * The fee to charge when the distance bands cannot decide.
 *
 * Configured bands always win now. The flat `deliveryFee` used to take priority
 * over them, which is how a fee higher than every band ended up on carts whose
 * distance was not known yet — a number no band would ever have produced. The
 * flat fee is only a fallback for the case it was meant for: no bands set up at
 * all.
 *
 * With bands present the cheapest one is the honest pre-address estimate; the
 * real distance replaces it as soon as an address is picked.
 */
function resolveBaseDeliveryFee(feeSettings = {}) {
  const bands = deliveryFeeBands(feeSettings);
  if (bands.length > 0) {
    return Math.min(...bands.map((range) => Number(range.fee)));
  }

  const flat = Number(feeSettings.deliveryFee);
  return Number.isFinite(flat) && flat >= 0 ? flat : 0;
}

/**
 * A trip longer than every configured band still has to be priced. Charging the
 * cheapest band for it would undercharge the longest deliveries, so use the
 * widest band — the same fallback calculateRiderEarning already uses for pay.
 */
function widestBandFee(feeSettings = {}) {
  const bands = deliveryFeeBands(feeSettings);
  if (bands.length === 0) return null;
  const widest = [...bands].sort((a, b) => Number(a?.max ?? 0) - Number(b?.max ?? 0)).pop();
  return Number(widest.fee);
}

/**
 * How far the platform actually delivers, in km.
 *
 * Taken from the widest configured band rather than a separate setting: the
 * bands are the only place a price exists for a distance, so a trip past the
 * last one is by definition a trip nobody has priced. Null when no bands are
 * configured — then there is nothing to derive a limit from and no limit is
 * enforced.
 */
export function serviceableRadiusKm(feeSettings = {}) {
  const maxima = deliveryFeeBands(feeSettings)
    .map((range) => Number(range?.max))
    .filter((max) => Number.isFinite(max) && max > 0);
  return maxima.length > 0 ? Math.max(...maxima) : null;
}

function matchFeeRange(ranges, distanceKm, pickValue) {
  if (!Array.isArray(ranges) || ranges.length === 0 || !Number.isFinite(distanceKm)) {
    return null;
  }

  const sorted = [...ranges].sort((a, b) => Number(a.min) - Number(b.min));
  for (let i = 0; i < sorted.length; i += 1) {
    const range = sorted[i] || {};
    const min = Number(range.min);
    const max = Number(range.max);
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue;

    const isLast = i === sorted.length - 1;
    const inRange = isLast
      ? distanceKm >= min && distanceKm <= max
      : distanceKm >= min && distanceKm < max;

    if (inRange) {
      const value = pickValue(range);
      return Number.isFinite(value) ? value : null;
    }
  }

  return null;
}

export async function loadActiveFeeSettings() {
  const feeDoc = await FoodFeeSettings.findOne({ isActive: { $ne: false } })
    .sort({ createdAt: -1 })
    .lean();

  return (
    feeDoc || {
      deliveryFee: 0,
      deliveryFeeRanges: [],
      platformFee: 0,
      gstRate: 0,
    }
  );
}

export function resolveUserDeliveryFee(feeSettings = {}, { subtotal = 0, distanceKm = null } = {}) {
  const ranges = Array.isArray(feeSettings.deliveryFeeRanges)
    ? feeSettings.deliveryFeeRanges
    : [];

  if (ranges.length > 0 && Number.isFinite(distanceKm)) {
    const matchedFee = matchFeeRange(ranges, distanceKm, (range) => Number(range.fee));
    if (Number.isFinite(matchedFee)) {
      return {
        deliveryFee: matchedFee,
        distanceKm: Number(distanceKm.toFixed(2)),
        source: 'distance',
      };
    }
  }

  // Distance known but past the last band — price it as the longest band.
  if (Number.isFinite(distanceKm)) {
    const overRangeFee = widestBandFee(feeSettings);
    if (overRangeFee != null) {
      return {
        deliveryFee: overRangeFee,
        distanceKm: Number(distanceKm.toFixed(2)),
        source: 'distance_over_range',
      };
    }
  }

  const fallbackFee = resolveBaseDeliveryFee(feeSettings);
  return {
    deliveryFee: fallbackFee,
    distanceKm: Number.isFinite(distanceKm) ? Number(distanceKm.toFixed(2)) : null,
    source: Number.isFinite(distanceKm) ? 'default_unmatched_range' : 'default',
  };
}

export function calculateRiderEarning(feeSettings = {}, distanceKm) {
  const distance = Number(distanceKm);
  if (!Number.isFinite(distance) || distance < 0) return 0;

  const ranges = Array.isArray(feeSettings.deliveryFeeRanges)
    ? feeSettings.deliveryFeeRanges
    : [];
  if (ranges.length === 0) return 0;

  // basePay and perKm are mutually exclusive (the admin UI enforces this too):
  // a flat basePay wins, otherwise pay per km of the actual trip.
  const payFor = (range) => {
    const basePay = Number(range?.deliveryBoyBasePay || 0);
    const perKm = Number(range?.deliveryBoyPerKm || 0);

    if (basePay > 0) return basePay;
    if (perKm > 0) return distance * perKm;
    return 0;
  };

  const matched = matchFeeRange(ranges, distance, payFor);
  // A matched band is authoritative — including an explicit 0.
  if (matched != null && Number.isFinite(matched)) return Math.round(matched);

  // No band covers this distance. The customer is still charged (resolveUserDeliveryFee
  // falls back to the base fee), so paying the rider 0 here would mean unpaid work on a
  // real delivery whenever the bands don't span the dispatch radius. Fall back to the
  // widest configured band instead of silently zeroing the payout.
  const widest = [...ranges].sort(
    (a, b) => Number(a?.max ?? 0) - Number(b?.max ?? 0),
  )[ranges.length - 1];
  const fallback = payFor(widest);
  return Number.isFinite(fallback) ? Math.round(fallback) : 0;
}

/**
 * The address the trip should be priced against.
 *
 * Order creation passes a full `deliveryAddress`, but the checkout preview only
 * ever sends `deliveryAddressId`, and the cart summary sends neither — nothing
 * resolved either, so `distanceKm` came out null on every preview and the
 * distance bands were skipped entirely in favour of the flat fallback fee. The
 * customer saw one delivery charge at checkout and was billed another on
 * placing the order.
 *
 * An explicitly chosen address wins even when it has no coordinates: pricing a
 * different address than the one the customer picked would be worse than
 * falling back to the flat fee.
 */
async function resolveDeliveryAddress(userId, dto) {
  if (parseGeoPoint(dto.deliveryAddress)) return dto.deliveryAddress;
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return dto.deliveryAddress;
  }

  const user = await FoodUser.findById(userId).select('addresses').lean();
  const addresses = Array.isArray(user?.addresses) ? user.addresses : [];
  if (addresses.length === 0) return dto.deliveryAddress;

  const wantedId = String(dto.deliveryAddressId || '').trim();
  const chosen =
    (wantedId && addresses.find((entry) => String(entry?._id) === wantedId)) ||
    addresses.find((entry) => entry?.isDefault) ||
    addresses[0];

  return chosen || dto.deliveryAddress;
}

export async function calculateOrderPricing(userId, dto, options = {}) {
  const at = options.at instanceof Date ? options.at : new Date();
  const restaurant =
    options.restaurant || (await loadRestaurantForOrdering(dto.restaurantId));

  if (!options.skipAvailabilityCheck) {
    assertRestaurantOpenForOrdering(restaurant, at);
  }

  // Eating inside the restaurant: the "address" is the restaurant itself and nothing is delivered.
  const inRestaurant = dto.serviceType === "self_service" || dto.serviceType === "dine_in";
  const deliveryAddress = inRestaurant
    ? restaurantAsAddress(restaurant, dto.tableLabel)
    : normalizeDeliveryAddress(await resolveDeliveryAddress(userId, dto));

  const resolvedItems = await resolveOrderCartItems(dto.restaurantId, dto.items);
  const items = resolvedItems.map((item) => ({
    ...item,
    price: Number(item.price) || 0,
    quantity: Number(item.quantity) || 1,
  }));
  const subtotal = round2(
    items.reduce(
      (sum, it) => sum + (Number(it.price) || 0) * (Number(it.quantity) || 1),
      0,
    ),
  );

  const feeSettings = await loadActiveFeeSettings();

  const packagingFee = 0;
  const platformFee = Number(feeSettings.platformFee || 0);

  let distanceKm = await getDeliveryDistanceKm(restaurant, deliveryAddress);
  const straightLineKm = calculateDistanceKm(restaurant, deliveryAddress);

  // Nothing stopped a customer ordering from a restaurant on the other side of
  // the country — one live order ran 999 km from a Punjab kitchen to an Indore
  // address, priced off the end of the bands. Refuse the order rather than
  // quote a fee for a delivery that cannot happen.
  //
  // Skipped when the distance is unknown (no address yet, or a restaurant with
  // no coordinates): an unknown distance is not evidence of a long one, and
  // blocking on it would break carts that are simply not ready to be priced.
  const radiusKm = serviceableRadiusKm(feeSettings);
  if (Number.isFinite(distanceKm) && radiusKm != null && distanceKm > radiusKm) {
    throw new ValidationError(
      `${restaurant.restaurantName || 'This restaurant'} is ${distanceKm.toFixed(
        1,
      )} km away and only delivers within ${radiusKm} km. Please choose a closer restaurant or a different address.`,
    );
  }

  const deliveryFeeResult = resolveUserDeliveryFee(feeSettings, { subtotal, distanceKm });
  let deliveryFee = inRestaurant ? 0 : round2(deliveryFeeResult.deliveryFee);
  distanceKm = deliveryFeeResult.distanceKm ?? distanceKm;

  // In-hotel ordering: a scanned room/table QR (or live GPS, per admin settings)
  // puts the customer inside this restaurant's hotel. Checked once and reused for
  // the coupon below. Never blocks a normal order: a failed check just means the
  // order is not in-hotel.
  let hotelCheck = null;
  const ensureHotelCheck = async (radiusMeters) => {
    if (!hotelCheck || (radiusMeters && !hotelCheck.ok)) {
      hotelCheck = await checkInsideHotel({
        userId,
        restaurant,
        hotelSessionToken: dto.hotelSessionToken,
        deviceLocation: dto.deviceLocation,
        radiusMeters,
      });
    }
    return hotelCheck;
  };
  if (dto.hotelSessionToken) await ensureHotelCheck();

  let discount = 0;
  let appliedCoupon = null;
  let couponError = null;
  let couponFreeDelivery = false;
  const codeRaw = dto.couponCode
    ? String(dto.couponCode).trim().toUpperCase()
    : "";

  if (codeRaw) {
    const now = new Date();
    const offer = await FoodOffer.findOne({ couponCode: codeRaw }).lean();
    if (offer) {
      const offerEnd = offer.endDate ? new Date(offer.endDate) : null;
      if (offerEnd && offerEnd.getHours() === 0 && offerEnd.getMinutes() === 0) {
        offerEnd.setHours(23, 59, 59, 999);
      }
      const endOk = !offerEnd || now <= offerEnd;
      const startOk = !offer.startDate || now >= new Date(offer.startDate);
      const statusOk = offer.status === "active" && offer.showInCart !== false;
      const selectedRestaurantIds = Array.isArray(offer.restaurantIds) && offer.restaurantIds.length > 0
        ? offer.restaurantIds
        : [offer.restaurantId].filter(Boolean);
      const scopeOk =
        offer.restaurantScope !== "selected" ||
        selectedRestaurantIds.some((id) => String(id) === String(dto.restaurantId || ""));
      const minOk = subtotal >= (Number(offer.minOrderValue) || 0);
      let usageOk = true;
      if (
        Number(offer.usageLimit) > 0 &&
        Number(offer.usedCount || 0) >= Number(offer.usageLimit)
      ) {
        usageOk = false;
      }

      let perUserOk = true;
      if (userId && mongoose.Types.ObjectId.isValid(userId) && Number(offer.perUserLimit) > 0) {
        const usage = await FoodOfferUsage.findOne({
          offerId: offer._id,
          userId: new mongoose.Types.ObjectId(userId),
        }).lean();
        if (usage && Number(usage.count) >= Number(offer.perUserLimit)) {
          perUserOk = false;
        }
      }

      let firstOrderOk = true;
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        if (offer.customerScope === "first-time") {
          const c = await FoodOrder.countDocuments({
            userId: new mongoose.Types.ObjectId(userId),
          });
          firstOrderOk = c === 0;
        }
        if (offer.isFirstOrderOnly === true) {
          const c2 = await FoodOrder.countDocuments({
            userId: new mongoose.Types.ObjectId(userId),
          });
          if (c2 > 0) firstOrderOk = false;
        }
      }

      let allowed =
        statusOk &&
        startOk &&
        endOk &&
        scopeOk &&
        minOk &&
        usageOk &&
        perUserOk &&
        firstOrderOk;

      // Hotel-only coupon: valid only for its hotel, and only while the customer is inside it.
      if (allowed && offer.locationLock?.enabled) {
        if (String(offer.locationLock.restaurantId || '') !== String(dto.restaurantId || '')) {
          allowed = false;
          couponError = 'This code is valid only at the hotel it was issued for.';
        } else {
          const check = await ensureHotelCheck(offer.locationLock.radiusMeters);
          if (!check.ok) {
            allowed = false;
            couponError = check.reason;
          }
        }
      }

      if (allowed) {
        couponFreeDelivery = offer.freeDelivery === true;
        if (offer.discountType === "percentage") {
          const raw = subtotal * (Number(offer.discountValue) / 100);
          const capped = Number(offer.maxDiscount)
            ? Math.min(raw, Number(offer.maxDiscount))
            : raw;
          discount = Math.max(0, Math.min(subtotal, Math.floor(capped)));
        } else {
          discount = Math.max(
            0,
            Math.min(subtotal, Math.floor(Number(offer.discountValue) || 0)),
          );
        }
        appliedCoupon = { code: codeRaw, discount };
      }
    }
  }

  // In-hotel orders carried by hotel staff need no rider, so there is no delivery fee
  // to charge. A free-delivery hotel promo waives the fee even when a rider delivers;
  // who bears that cost comes from the Merchant Program settings.
  let deliveryFeeWaived = 0;
  let deliveryFeeWaivedRestaurantShare = 0;
  let inHotel = null;
  if (hotelCheck?.ok) {
    const programSettings = await getMerchantProgramSettings();
    const byStaff = programSettings.hotel.inHotelDeliveryBy === 'hotel_staff';
    inHotel = {
      restaurantId: String(restaurant._id),
      spotId: hotelCheck.spotId,
      spotLabel: hotelCheck.spotLabel || '',
      verifiedBy: hotelCheck.verifiedBy,
      distanceMeters: hotelCheck.distanceMeters,
      deliveredByHotelStaff: byStaff,
    };
    if (byStaff && deliveryFee > 0) {
      deliveryFeeWaived = deliveryFee;
      deliveryFee = 0;
    } else if (couponFreeDelivery && deliveryFee > 0) {
      const funding = programSettings.hotel.freeDeliveryFundedBy;
      const restaurantPct =
        funding === 'restaurant'
          ? 100
          : funding === 'split'
            ? 100 - Number(programSettings.hotel.freeDeliveryPlatformSharePercent || 0)
            : 0;
      deliveryFeeWaived = deliveryFee;
      deliveryFeeWaivedRestaurantShare = round2((deliveryFee * restaurantPct) / 100);
      deliveryFee = 0;
    }
  }

  // GST is charged on the post-discount item value (discount is already clamped to <= subtotal).
  const gstRate = Number(feeSettings.gstRate || 0);
  const tax =
    Number.isFinite(gstRate) && gstRate > 0
      ? Math.round(Math.max(0, subtotal - discount) * (gstRate / 100))
      : 0;

  const deliveryFeeGstRate = resolveDeliveryFeeGstRate(feeSettings);
  const deliveryFeeGst = computeDeliveryFeeGst(deliveryFee, deliveryFeeGstRate);

  const total = round2(
    Math.max(
      0,
      subtotal + packagingFee + deliveryFee + deliveryFeeGst + platformFee + tax - discount,
    ),
  );

  const basePricing = {
    subtotal,
    tax,
    packagingFee,
    deliveryFee,
    deliveryFeeGst,
    platformFee,
    discount,
    total,
    // The rates behind `tax` and `deliveryFeeGst`, so the apps can label the
    // bill rows ("GST (5%)") instead of showing a bare rupee figure.
    gstRate,
    deliveryFeeGstRate,
    currency: "INR",
    couponCode: appliedCoupon?.code || codeRaw || null,
    appliedCoupon,
    couponError,
    deliveryFeeWaived,
    deliveryFeeWaivedRestaurantShare,
    distanceKm: Number.isFinite(distanceKm) ? Number(distanceKm.toFixed(2)) : null,
    roadDistanceKm: Number.isFinite(distanceKm) ? Number(distanceKm.toFixed(2)) : null,
    straightLineDistanceKm: Number.isFinite(straightLineKm)
      ? Number(straightLineKm.toFixed(2))
      : null,
    deliveryFeeBreakdown: deliveryFeeResult.breakdown || null,
  };

  const pricing = applyDeliveryModePricing(
    basePricing,
    inRestaurant ? "basic" : dto.deliveryMode,
    Number(feeSettings.quickDeliveryFee) || 0,
  );

  const priceChanges = (Array.isArray(dto.items) ? dto.items : [])
    .map((rawItem) => {
      const itemId = String(rawItem?.itemId || rawItem?.id || '').trim();
      const resolved = items.find((entry) => String(entry.itemId) === itemId);
      if (!resolved) return null;

      const previousPrice = Number(rawItem?.price);
      const nextPrice = Number(resolved.price);
      if (!Number.isFinite(previousPrice) || previousPrice === nextPrice) return null;

      return {
        itemId,
        name: resolved.name,
        previousPrice,
        price: nextPrice,
      };
    })
    .filter(Boolean);

  return {
    items,
    priceChanges,
    pricing: {
      ...pricing,
      deliveryFeeBreakdown: {
        source: deliveryFeeResult.source,
        distanceKm: Number.isFinite(distanceKm) ? Number(distanceKm.toFixed(2)) : null,
        deliveryFee,
        message: Number.isFinite(distanceKm)
          ? `Distance: ${Number(distanceKm).toFixed(1)} km`
          : null,
      },
    },
    // Set when the customer is verified inside this restaurant's hotel (QR / GPS).
    inHotel,
  };
}

/** The restaurant's own address, used as the order address for self-service and dine-in orders. */
export function restaurantAsAddress(restaurant, tableLabel = '') {
  const coords = restaurant?.location?.coordinates;
  const hasCoords = Array.isArray(coords) && coords.length === 2 && coords.every(Number.isFinite);
  const name = String(restaurant?.restaurantName || 'Restaurant');
  return normalizeDeliveryAddress({
    label: 'Other',
    street: tableLabel ? `Table ${tableLabel}, ${name}` : `Counter, ${name}`,
    additionalDetails: restaurant?.addressLine1 || '',
    city: restaurant?.city || restaurant?.area || 'NA',
    state: restaurant?.state || 'NA',
    zipCode: restaurant?.pincode || '',
    ...(hasCoords
      ? { latitude: coords[1], longitude: coords[0], location: { type: 'Point', coordinates: coords } }
      : {}),
  });
}
