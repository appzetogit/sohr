import crypto from 'crypto';
import mongoose from 'mongoose';

const orderItemSchema = new mongoose.Schema(
    {
        itemId: { type: String, required: true, trim: true },
        name: { type: String, required: true, trim: true },
        variantId: { type: String, trim: true, default: '' },
        variantName: { type: String, trim: true, default: '' },
        variantPrice: { type: Number, min: 0, default: 0 },
        price: { type: Number, required: true, min: 0 },
        /** Compare-at / other-platform unit price snapshot at order time. */
        otherPrice: { type: Number, min: 0, default: 0 },
        quantity: { type: Number, required: true, min: 1 },
        isVeg: { type: Boolean, default: true },
        image: { type: String, default: '' },
        notes: { type: String, default: '' },
        /**
         * Add-ons chosen for this line, priced and named as at order time.
         *
         * Recorded rather than derived: an add-on's price can change, and the
         * order must keep what the customer was actually charged. `price` here
         * is per unit of the line, already folded into `price` above.
         *
         * The field did not exist before, so add-ons the customer selected were
         * dropped entirely — not billed, not shown, not recoverable afterwards.
         */
        addons: {
            type: [
                new mongoose.Schema(
                    {
                        addonId: { type: String, trim: true, default: '' },
                        name: { type: String, trim: true, default: '' },
                        price: { type: Number, min: 0, default: 0 }
                    },
                    { _id: false }
                )
            ],
            default: []
        }
    },
    { _id: false }
);

const deliveryAddressSchema = new mongoose.Schema(
    {
        label: { type: String, enum: ['Home', 'Office', 'Other'], default: 'Home' },
        name: { type: String, default: '', trim: true },
        fullName: { type: String, default: '', trim: true },
        street: { type: String, required: true, trim: true },
        additionalDetails: { type: String, default: '', trim: true },
        city: { type: String, required: true, trim: true },
        state: { type: String, required: true, trim: true },
        zipCode: { type: String, default: '', trim: true },
        phone: { type: String, default: '', trim: true },
        // Google Maps link the customer shared (WhatsApp orders); the rider opens it.
        locationLink: { type: String, default: '', trim: true },
        location: {
            type: { type: String, enum: ['Point'], default: 'Point' },
            coordinates: { type: [Number], default: undefined }
        }
    },
    { _id: false }
);

const pricingSchema = new mongoose.Schema(
    {
        subtotal: { type: Number, required: true, min: 0 },
        tax: { type: Number, default: 0, min: 0 },
        // GST % applied to this order (kept so later edits split tax correctly).
        gstRate: { type: Number, default: 0, min: 0, max: 100 },
        packagingFee: { type: Number, default: 0, min: 0 },
        deliveryFee: { type: Number, default: 0, min: 0 },
        deliveryFeeGst: { type: Number, default: 0, min: 0 },
        platformFee: { type: Number, default: 0, min: 0 },
        /** Extra surcharge when user selects Quick Mode (also included in platformFee). */
        quickDeliveryFee: { type: Number, default: 0, min: 0 },
        deliveryMode: { type: String, enum: ['basic', 'quick'], default: 'basic' },
        restaurantCommission: { type: Number, default: 0, min: 0 },
        discount: { type: Number, default: 0, min: 0 },
        couponCode: { type: String, default: null, trim: true, uppercase: true },
        /** Delivery fee a free-delivery hotel promo waived (deliveryFee is then 0). */
        deliveryFeeWaived: { type: Number, default: 0, min: 0 },
        /** Part of deliveryFeeWaived the restaurant bears, per Merchant Program settings. */
        deliveryFeeWaivedRestaurantShare: { type: Number, default: 0, min: 0 },
        total: { type: Number, required: true, min: 0 },
        currency: { type: String, default: 'INR' },
        /** Straight-line restaurant ↔ customer km (fee calculation) */
        distanceKm: { type: Number, default: null, min: 0 },
        /** Driving / road restaurant ↔ customer km (Directions API) */
        roadDistanceKm: { type: Number, default: null, min: 0 },
        roadDurationMins: { type: Number, default: null, min: 0 },
    },
    { _id: false }
);

const paymentSchema = new mongoose.Schema(
    {
        method: {
            type: String,
            enum: ['cash', 'razorpay', 'razorpay_qr', 'wallet'],
            required: true
        },
        status: {
            type: String,
            enum: [
                'cod_pending',
                'created',
                'authorized',
                'paid',
                'failed',
                'refunded',
                'pending_qr'
            ],
            default: 'cod_pending'
        },
        amountDue: { type: Number, min: 0 },
        razorpay: {
            orderId: { type: String },
            paymentId: { type: String },
            signature: { type: String }
        },
        qr: {
            qrId: { type: String },
            imageUrl: { type: String },
            paymentLinkId: { type: String },
            shortUrl: { type: String },
            status: { type: String },
            expiresAt: { type: Date }
        },
        // ✅ NEW: Added refund object to track refund status without breaking existing flow
        refund: {
            status: { 
                type: String, 
                enum: ['none', 'pending', 'processed', 'failed'], 
                default: 'none' 
            },
            amount: { type: Number, default: 0 },
            refundId: { type: String, default: '' },
            processedAt: { type: Date }
        }
    },
    { _id: false }
);

const dispatchSchema = new mongoose.Schema(
    {
        modeAtCreation: { type: String, enum: ['auto'], default: 'auto' },
        status: {
            type: String,
            // 'in_house': delivered by the hotel's own staff (in-hotel orders); never dispatched to riders.
            enum: ['unassigned', 'assigned', 'accepted', 'rejected', 'cancelled', 'in_house'],
            default: 'unassigned'
        },
        deliveryPartnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodDeliveryPartner', default: null },
        /**
         * 'ADMIN' when an admin hand-picked the rider for this order.
         *
         * Auto-dispatch must leave those alone: tryAutoAssign reclaims any 'assigned'
         * order older than the accept window, which would otherwise broadcast a
         * manually assigned order to every nearby rider ~50s later. Stays 'ADMIN'
         * after a reject/timeout too — the order goes back to the admin, not to the
         * broadcast hunt. Resend / Deassign & Resend set it back to 'AUTO'.
         */
        assignedBy: { type: String, enum: ['ADMIN', 'AUTO'], default: 'AUTO' },
        assignedAt: { type: Date },
        acceptedAt: { type: Date },
        /** List of partners who were offered this order (to avoid repeats and track timeouts) */
        offeredTo: [{
            partnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodDeliveryPartner' },
            at: { type: Date, default: Date.now },
            action: { type: String, enum: ['offered', 'rejected', 'timeout', 'deassigned'], default: 'offered' }
        }],
        dispatchingAt: { type: Date }
    },
    { _id: false }
);

const deliveryStateSchema = new mongoose.Schema(
    {
        currentPhase: {
            type: String,
            enum: [
                'en_route_to_pickup',
                'at_pickup',
                'en_route_to_delivery',
                'at_drop',
                'delivered',
                'completed'
            ],
            default: 'en_route_to_pickup'
        },
        status: { type: String, default: '' },
        reachedPickupAt: { type: Date, default: null },
        reachedDropAt: { type: Date, default: null },
        pickedUpAt: { type: Date, default: null },
        deliveredAt: { type: Date, default: null },
        /** Photo the rider takes of the bill / packed food at pickup. */
        billImageUrl: { type: String, default: '' },
        /** Photo the rider takes at the door when handing the order over. */
        deliveryImageUrl: { type: String, default: '' }
    },
    { _id: false }
);

const statusHistorySchema = new mongoose.Schema(
    {
        at: { type: Date, default: Date.now },
        byRole: { type: String, enum: ['USER', 'RESTAURANT', 'DELIVERY_PARTNER', 'ADMIN', 'SYSTEM'] },
        byId: { type: mongoose.Schema.Types.ObjectId },
        from: { type: String },
        to: { type: String },
        note: { type: String, default: '' }
    },
    { _id: false }
);

const orderEntityRatingSchema = new mongoose.Schema(
    {
        rating: { type: Number, min: 1, max: 5 },
        comment: { type: String, default: '', trim: true },
        ratedAt: { type: Date, default: Date.now }
    },
    { _id: false }
);

/** One rated dish. itemId matches items[].itemId on the same order. */
const orderItemRatingSchema = new mongoose.Schema(
    {
        itemId: { type: String, required: true, trim: true },
        name: { type: String, default: '', trim: true },
        rating: { type: Number, min: 1, max: 5, required: true },
        comment: { type: String, default: '', trim: true },
        ratedAt: { type: Date, default: Date.now }
    },
    { _id: false }
);

const orderRatingsSchema = new mongoose.Schema(
    {
        restaurant: { type: orderEntityRatingSchema, default: undefined },
        deliveryPartner: { type: orderEntityRatingSchema, default: undefined },
        /** The CUSTOMER, rated by the delivery partner after handover. */
        customer: { type: orderEntityRatingSchema, default: undefined },
        /** Per-dish ratings from the customer. */
        items: { type: [orderItemRatingSchema], default: [] }
    },
    { _id: false }
);

const deliveryVerificationSchema = new mongoose.Schema(
    {
        dropOtp: {
            required: { type: Boolean, default: false },
            verified: { type: Boolean, default: false }
        }
    },
    { _id: false }
);

const orderSchema = new mongoose.Schema(
    {
        order_id: {
            type: String,
            unique: true,
            sparse: true,
            index: true
        },
        /** Compatibility alias: satisfies rogue unique index 'orderId_1' found in legacy deployments. */
        orderId: {
            type: String,
            unique: true,
            sparse: true,
            index: true
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodUser',
            required: true
        },
        restaurantId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodRestaurant',
            required: true
        },
        zoneId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodZone',
            index: true
        },
        transactionId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'FoodTransaction',
            index: true
        },
        /**
         * 'STANDARD'      - placed by a customer in the app.
         * 'MERCHANT_SELF' - placed by a verified merchant for a guest inside their own hotel.
         */
        orderType: {
            type: String,
            enum: ['STANDARD', 'MERCHANT_SELF'],
            default: 'STANDARD',
            index: true
        },
        /**
         * Where the customer eats.
         * 'delivery'     - normal home delivery by a rider.
         * 'self_service' - customer is inside the restaurant, collects at the counter, pays after collecting.
         * 'dine_in'      - customer has a booked table, food is served there, pays at the end.
         */
        serviceType: {
            type: String,
            enum: ['delivery', 'self_service', 'dine_in'],
            default: 'delivery',
            index: true
        },
        tableBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodTableBooking', default: null },
        tableLabel: { type: String, default: '' },
        /** Self-service: when the customer slid "collect" at the counter. */
        collectedAt: { type: Date, default: null },
        /** Snapshot of the restaurant's free item for this order (e.g. "Free sweet"). */
        complimentaryItem: { type: String, default: '' },
        /** Secret on the bill QR; security scans it to check the bill is real and paid. */
        billCode: { type: String, default: '' },
        exitVerifiedAt: { type: Date, default: null },
        /** Set when the order is for a room/table inside the restaurant's own hotel. */
        inHotel: {
            type: new mongoose.Schema(
                {
                    restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant' },
                    spotId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodHotelSpot', default: null },
                    spotLabel: { type: String, default: '' },
                    verifiedBy: { type: String, enum: ['qr', 'gps', 'merchant'] },
                    distanceMeters: { type: Number, default: null },
                    /** true: hotel staff carry it to the room, no rider is dispatched. */
                    deliveredByHotelStaff: { type: Boolean, default: false }
                },
                { _id: false }
            ),
            default: undefined
        },
        /** MERCHANT_SELF orders only: how the guest paid and the commission applied. */
        selfOrder: {
            type: new mongoose.Schema(
                {
                    placedByRestaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant' },
                    paymentMode: { type: String, enum: ['cash', 'upi', 'room_bill'] },
                    commissionMode: { type: String, enum: ['platform_cut', 'merchant_earns'] },
                    commissionPercent: { type: Number, default: 0 },
                    commissionAmount: { type: Number, default: 0 },
                    settledAt: { type: Date, default: null }
                },
                { _id: false }
            ),
            default: undefined
        },
        items: {
            type: [orderItemSchema],
            required: true,
            validate: (v) => Array.isArray(v) && v.length > 0
        },
        deliveryAddress: {
            type: deliveryAddressSchema,
            required: true
        },
        customerName: { type: String, default: '', trim: true },
        customerPhone: { type: String, default: '', trim: true },
        pricing: {
            type: pricingSchema,
            required: false
        },
        /**
         * Denormalized payment snapshot for fast reads & legacy clients.
         * Authoritative audit trail: collection `food_order_payments` (FoodOrderPayment model).
         */
        payment: {
            type: paymentSchema,
            required: false
        },
        orderStatus: {
            type: String,
            enum: [
                'pending_payment',
                'created',
                'confirmed',
                'preparing',
                'ready_for_pickup',
                'reached_pickup',
                'picked_up',
                'reached_drop',
                'delivered',
                'cancelled_by_user',
                'cancelled_by_restaurant',
                'cancelled_by_admin'
            ],
            default: 'created'
        },
        dispatch: {
            type: dispatchSchema,
            default: () => ({})
        },
        deliveryState: {
            type: deliveryStateSchema,
            default: () => ({})
        },
        statusHistory: {
            type: [statusHistorySchema],
            default: []
        },
        ratings: {
            type: orderRatingsSchema,
            default: () => ({})
        },
        note: { type: String, default: '', trim: true },
        deliveryInstructions: { type: String, default: '', trim: true },
        acceptanceWindowSeconds: { type: Number, default: 240, min: 1 },
        acceptanceDeadlineAt: { type: Date, default: null },
        /** Idempotency guard so retries/duplicate calls never double-push the "new order" alert. */
        restaurantNotifiedAt: { type: Date, default: null },
        sendCutlery: { type: Boolean, default: true },
        deliveryFleet: { type: String, default: 'standard', trim: true },
        scheduledAt: { type: Date, default: null },
        riderEarning: { type: Number, default: 0, min: 0 },
        // Can be negative when discounts/rider pay exceed platform income; keep the real value visible.
        platformProfit: { type: Number, default: 0 },
        /** Restaurant ↔ customer driving distance (km) for delivery-partner offer UI */
        tripDistanceKm: { type: Number, default: null, min: 0 },
        tripDurationMins: { type: Number, default: null, min: 0 },
        /** Short per-day counter shown on the kitchen screen and the rider app, e.g. "006". Resets every day (IST). */
        displayNumber: { type: String, default: '' },
        /** IST calendar day `displayNumber` belongs to, YYYY-MM-DD. */
        orderDay: { type: String, default: '' },
        /**
         * 4-digit code the rider shows at the counter; staff match it against the
         * admin panel before handing food over. Only sent to the rider once they accept.
         */
        pickupPin: { type: String, default: '' },
        /** Plain 4-digit OTP for handover; cleared after successful verify (never expose to partner in API responses). */
        deliveryOtp: { type: String, default: '', select: false },
        deliveryVerification: {
            type: deliveryVerificationSchema,
            default: () => ({})
        },
        /** Latest rider location for this specific order (GeoJSON Point) */
        lastRiderLocation: {
            type: { type: String, enum: ['Point'] },
            coordinates: { type: [Number] }
        }
    },
    {
        collection: 'food_orders',
        timestamps: true
    }
);

orderSchema.index({ createdAt: -1 });
orderSchema.index({ orderStatus: 1, createdAt: -1 });
orderSchema.index({ 'deliveryAddress.location': '2dsphere' });

// The address schema defaults location.type to "Point", so an address saved without
// coordinates (a WhatsApp order typed in by the admin) would carry { type: "Point" }
// alone, which the 2dsphere index above rejects with "Can't extract geo keys".
// A location is only kept when it has a real [lng, lat] pair.
orderSchema.pre('validate', function dropIncompleteDeliveryLocation(next) {
    const coords = this.deliveryAddress?.location?.coordinates;
    const valid =
        Array.isArray(coords) &&
        coords.length === 2 &&
        coords.every((value) => Number.isFinite(Number(value)));
    if (this.deliveryAddress && !valid) {
        this.set('deliveryAddress.location', undefined);
    }
    next();
});
orderSchema.index({ lastRiderLocation: '2dsphere' });
orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, orderStatus: 1, createdAt: -1 });
orderSchema.index({ 'dispatch.deliveryPartnerId': 1, orderStatus: 1 });
orderSchema.index({ 'dispatch.status': 1, orderStatus: 1 });
orderSchema.index({ 'dispatch.status': 1, orderStatus: 1, updatedAt: -1 });
orderSchema.index({ 'dispatch.deliveryPartnerId': 1, 'dispatch.status': 1, updatedAt: -1 });
orderSchema.index({ 'payment.status': 1, createdAt: -1 });
orderSchema.index({ 'payment.method': 1, createdAt: -1 });

/** Per-day order sequences (`daily:YYYY-MM-DD` → last number handed out). */
const orderCounterSchema = new mongoose.Schema(
    {
        key: { type: String, required: true, unique: true },
        seq: { type: Number, default: 0 },
    },
    { collection: 'food_order_counters' }
);
export const FoodOrderCounter = mongoose.model('FoodOrderCounter', orderCounterSchema);

/** Today's date in India (UTC+5:30) as YYYY-MM-DD; the daily order number resets at IST midnight. */
function istDay(now = Date.now()) {
    return new Date(now + 330 * 60 * 1000).toISOString().slice(0, 10);
}

orderSchema.pre('save', async function (next) {
    try {
        if (!this.order_id) {
            // 6 timestamp digits + 4 random digits, verified against the collection.
            // The old 4+3 format collided after a few thousand orders (birthday paradox),
            // which made display-id lookups match the wrong order.
            for (let attempt = 0; attempt < 5 && !this.order_id; attempt += 1) {
                const timestamp = Date.now().toString().slice(-6);
                const random = Math.floor(1000 + Math.random() * 9000);
                const candidate = `FOD-${timestamp}${random}`;
                const exists = await this.constructor.exists({
                    $or: [{ order_id: candidate }, { orderId: candidate }],
                });
                if (!exists) this.order_id = candidate;
            }
            if (!this.order_id) {
                // Guaranteed unique: derived from this document's own ObjectId.
                this.order_id = `FOD-${this._id.toString().slice(-10).toUpperCase()}`;
            }
        }
        // Synchronize camelCase alias to satisfy unique index 'orderId_1'
        if (this.order_id) {
            this.orderId = this.order_id;
        }
        if (this.isNew && !this.displayNumber) {
            // Atomic per-day sequence, so two orders created at once never share a number.
            const orderDay = istDay();
            const counter = await FoodOrderCounter.findOneAndUpdate(
                { key: `daily:${orderDay}` },
                { $inc: { seq: 1 } },
                { upsert: true, new: true },
            ).lean();
            this.orderDay = orderDay;
            this.displayNumber = String(counter.seq).padStart(3, '0');
        }
        if (this.isNew && !this.pickupPin) {
            this.pickupPin = String(Math.floor(1000 + Math.random() * 9000));
        }
        if (this.isNew && !this.billCode) {
            this.billCode = crypto.randomBytes(6).toString('hex');
        }
        next();
    } catch (err) {
        next(err);
    }
});

export const FoodOrder = mongoose.model('FoodOrder', orderSchema);

const settingsSchema = new mongoose.Schema(
    {
        key: { type: String, required: true, unique: true, trim: true },
        dispatchMode: { type: String, enum: ['auto'], default: 'auto' },
        updatedBy: {
            role: { type: String },
            adminId: { type: mongoose.Schema.Types.ObjectId },
            at: { type: Date }
        }
    },
    { collection: 'food_settings', timestamps: true }
);

export const FoodSettings = mongoose.model('FoodSettings', settingsSchema);
