import mongoose from 'mongoose';

/**
 * One row per delivered order that a referral commission was decided for.
 * The unique orderId makes the award idempotent: a retried hook can never pay twice.
 */
const referralEarningSchema = new mongoose.Schema(
    {
        orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodOrder', required: true, unique: true },
        orderDisplayId: { type: String, default: '' },
        referrerId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodUser', required: true, index: true },
        refereeId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodUser', required: true, index: true },
        restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant', default: null },
        /** Order amount the percentage was applied to. */
        baseAmount: { type: Number, required: true, min: 0, default: 0 },
        /** Settings snapshot at award time, so later setting changes do not rewrite history. */
        percent: { type: Number, required: true, min: 0, default: 0 },
        fundedBy: { type: String, enum: ['platform', 'restaurant'], default: 'platform' },
        amount: { type: Number, required: true, min: 0, default: 0 },
        status: {
            type: String,
            enum: ['credited', 'reversed', 'skipped'],
            required: true,
            index: true
        },
        skipReason: { type: String, default: '' },
        reversedAt: { type: Date },
        reverseReason: { type: String, default: '' }
    },
    { collection: 'food_referral_earnings', timestamps: true }
);

referralEarningSchema.index({ referrerId: 1, createdAt: -1 });
referralEarningSchema.index({ status: 1, createdAt: -1 });

export const FoodReferralEarning = mongoose.model('FoodReferralEarning', referralEarningSchema);
