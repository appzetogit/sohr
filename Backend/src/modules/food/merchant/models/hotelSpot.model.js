import mongoose from 'mongoose';

/**
 * A room, table or lobby inside a merchant's hotel. Each spot has a printable QR;
 * scanning it puts the customer "inside the hotel" for hotel-locked promo codes.
 *
 * qrSecret signs the QR. Rotating it invalidates every printed copy of that QR.
 */
const hotelSpotSchema = new mongoose.Schema(
    {
        restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant', required: true, index: true },
        label: { type: String, required: true, trim: true, maxlength: 60 },
        type: { type: String, enum: ['room', 'table', 'lobby', 'other'], default: 'room' },
        qrSecret: { type: String, required: true, select: false },
        isActive: { type: Boolean, default: true, index: true }
    },
    { collection: 'food_hotel_spots', timestamps: true }
);

hotelSpotSchema.index({ restaurantId: 1, label: 1 }, { unique: true });

export const FoodHotelSpot = mongoose.model('FoodHotelSpot', hotelSpotSchema);
