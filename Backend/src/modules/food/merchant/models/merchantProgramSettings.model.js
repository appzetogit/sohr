import mongoose from 'mongoose';

/**
 * One admin-managed document that controls the hotel promo, merchant KYC and
 * merchant self-order features. Every business decision the client has not yet
 * fixed (who pays, which check, how much) is a field here, so the admin can change
 * it from the panel without a deploy.
 *
 * Read through getMerchantProgramSettings(), which fills in defaults for any field
 * an older document is missing.
 */
const merchantProgramSettingsSchema = new mongoose.Schema(
    {
        hotel: {
            /** Master switch for hotel-locked promo codes and QR room/table spots. */
            enabled: { type: Boolean, default: true },
            /**
             * How the customer proves they are inside the hotel:
             *  'qr'        - must scan a room/table QR (default, hardest to fake)
             *  'gps'       - live phone GPS within the radius
             *  'qr_or_gps' - either is accepted
             */
            verificationMode: { type: String, enum: ['qr', 'gps', 'qr_or_gps'], default: 'qr' },
            /** Default radius for the GPS check; an offer may override it. */
            defaultRadiusMeters: { type: Number, min: 10, max: 2000, default: 100 },
            /** GPS fixes less accurate than this are refused. */
            maxGpsAccuracyMeters: { type: Number, min: 5, max: 1000, default: 100 },
            /** How long a QR scan keeps the customer "inside the hotel". */
            sessionHours: { type: Number, min: 1, max: 48, default: 3 },
            /** Who carries in-hotel orders to the room/table. */
            inHotelDeliveryBy: { type: String, enum: ['hotel_staff', 'rider'], default: 'hotel_staff' },
            /** Who bears the delivery fee waived by a free-delivery hotel promo. */
            freeDeliveryFundedBy: { type: String, enum: ['platform', 'restaurant', 'split'], default: 'platform' },
            /** With 'split': the platform's share of the waived fee, in percent. */
            freeDeliveryPlatformSharePercent: { type: Number, min: 0, max: 100, default: 50 },
            /** Who may create hotel-locked promo codes. */
            promoCreators: { type: String, enum: ['merchant', 'admin', 'both'], default: 'both' },
            /** Ceiling on a merchant-created percentage discount. */
            maxMerchantDiscountPercent: { type: Number, min: 0, max: 100, default: 50 }
        },
        kyc: {
            /**
             * 'features_only' - KYC unlocks self-order and hotel promos only.
             * 'go_live'       - customers cannot order from the restaurant until KYC is approved.
             */
            requiredFor: { type: String, enum: ['features_only', 'go_live'], default: 'features_only' },
            requireOwnerPan: { type: Boolean, default: true },
            requireOwnerAadhaar: { type: Boolean, default: true },
            requireBusinessProof: { type: Boolean, default: true },
            /** Which business proofs the merchant may choose from. */
            allowedBusinessProofs: {
                type: [{ type: String, enum: ['MSME', 'HOTEL_AGREEMENT'] }],
                default: ['MSME', 'HOTEL_AGREEMENT']
            },
            /** What happens when a hotel agreement's validTill date passes. */
            agreementExpiryAction: { type: String, enum: ['lock', 'remind_only'], default: 'lock' },
            /** Days before agreement expiry to remind the merchant. */
            reminderDays: { type: [Number], default: [15, 3] }
        },
        selfOrder: {
            enabled: { type: Boolean, default: true },
            /**
             * 'platform_cut'   - the platform keeps commissionPercent of the order; the
             *                    merchant collected the money, so it is deducted from payout.
             * 'merchant_earns' - the merchant earns commissionPercent, added to payout.
             */
            commissionMode: { type: String, enum: ['platform_cut', 'merchant_earns'], default: 'platform_cut' },
            commissionPercent: { type: Number, min: 0, max: 100, default: 10 },
            /** How the merchant may record that the guest paid. */
            allowedPaymentModes: {
                type: [{ type: String, enum: ['cash', 'upi', 'room_bill'] }],
                default: ['cash', 'upi', 'room_bill']
            }
        },
        isActive: { type: Boolean, default: true, index: true }
    },
    { collection: 'food_merchant_program_settings', timestamps: true }
);

merchantProgramSettingsSchema.index({ isActive: 1, createdAt: -1 });

export const FoodMerchantProgramSettings = mongoose.model(
    'FoodMerchantProgramSettings',
    merchantProgramSettingsSchema
);
