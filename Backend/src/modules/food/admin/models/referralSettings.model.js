import mongoose from 'mongoose';

const referralSettingsSchema = new mongoose.Schema(
    {
        referralRewardUser: { type: Number, min: 0, default: 0 },
        referralRewardDelivery: { type: Number, min: 0, default: 0 },
        referralLimitUser: { type: Number, min: 0, default: 0 },
        referralLimitDelivery: { type: Number, min: 0, default: 0 },
        /**
         * Shareable invite link templates, one per role. Put {code} where the referral code
         * belongs; if omitted, ?ref=<code> is appended. Blank disables the link and the app
         * shares the bare code instead. Works for a web signup URL or a store listing, e.g.
         *   https://suvio.example.com/food/delivery/signup?ref={code}
         *   https://play.google.com/store/apps/details?id=com.example.app&referrer={code}
         */
        referralLinkUser: { type: String, default: '', trim: true },
        referralLinkDelivery: { type: String, default: '', trim: true },
        /**
         * Per-order referral commission: the referrer earns a percentage of every
         * delivered order placed by a customer they referred. Credited to the
         * referrer's wallet; reversed if the order is refunded.
         */
        orderCommissionEnabled: { type: Boolean, default: false },
        /** Percent on the referred customer's FIRST earning order. */
        orderCommissionPercent: { type: Number, min: 0, max: 100, default: 5 },
        /** Percent on every later order, for the life of the referral. */
        orderCommissionRepeatPercent: { type: Number, min: 0, max: 100, default: 1 },
        /** Who pays the commission: the platform's margin, or the restaurant's payout. */
        orderCommissionFundedBy: { type: String, enum: ['platform', 'restaurant'], default: 'platform' },
        /** Days after the referred customer signed up during which orders earn. 0 = lifetime. */
        orderCommissionValidityDays: { type: Number, min: 0, default: 0 },
        /** Max earning orders per referred customer. 0 = unlimited. */
        orderCommissionMaxOrders: { type: Number, min: 0, default: 0 },
        /** Cap per order in rupees. 0 = no cap. */
        orderCommissionMaxPerOrder: { type: Number, min: 0, default: 0 },
        /** Cap on the total a referrer can earn from one referred customer. 0 = no cap. */
        orderCommissionMaxPerReferee: { type: Number, min: 0, default: 0 },
        /** Orders below this item subtotal earn nothing. */
        orderCommissionMinOrderValue: { type: Number, min: 0, default: 0 },
        /** Take the commission back when a delivered order is refunded. */
        orderCommissionReverseOnRefund: { type: Boolean, default: true },
        /** When reversing, allow the referrer's wallet to go negative (recovered from future credits). */
        orderCommissionAllowNegativeBalance: { type: Boolean, default: true },
        isActive: { type: Boolean, default: true, index: true }
    },
    { collection: 'food_referral_settings', timestamps: true }
);

referralSettingsSchema.index({ isActive: 1, createdAt: -1 });

export const FoodReferralSettings = mongoose.model('FoodReferralSettings', referralSettingsSchema);

