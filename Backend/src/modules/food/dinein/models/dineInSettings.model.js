import mongoose from 'mongoose';

/**
 * Per-restaurant settings for eating inside the restaurant: the free item on every
 * order and how table booking charges change with time.
 */
const dineInSettingsSchema = new mongoose.Schema(
    {
        restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant', required: true, unique: true },
        complimentaryItem: {
            enabled: { type: Boolean, default: true },
            name: { type: String, trim: true, maxlength: 80, default: 'Free sweet' }
        },
        tableBooking: {
            enabled: { type: Boolean, default: true },
            /** How long one booking holds a table. */
            slotMinutes: { type: Number, min: 15, max: 600, default: 90 },
            weekendExtraPercent: { type: Number, min: 0, max: 500, default: 0 },
            peakStart: { type: String, default: '19:00' },
            peakEnd: { type: String, default: '22:00' },
            peakExtraPercent: { type: Number, min: 0, max: 500, default: 0 },
            festivals: {
                type: [
                    new mongoose.Schema(
                        {
                            date: { type: String, required: true }, // YYYY-MM-DD (IST)
                            name: { type: String, trim: true, maxlength: 60, default: '' },
                            extraPercent: { type: Number, min: 0, max: 500, default: 0 }
                        },
                        { _id: false }
                    )
                ],
                default: []
            }
        }
    },
    { collection: 'food_dinein_settings', timestamps: true }
);

export const FoodDineInSettings = mongoose.model('FoodDineInSettings', dineInSettingsSchema);
