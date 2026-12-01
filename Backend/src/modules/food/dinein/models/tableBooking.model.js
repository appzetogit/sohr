import mongoose from 'mongoose';

const tableBookingSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodUser', required: true, index: true },
        restaurantId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodRestaurant', required: true, index: true },
        tableId: { type: mongoose.Schema.Types.ObjectId, ref: 'FoodHotelSpot', required: true },
        tableLabel: { type: String, default: '' },
        guests: { type: Number, min: 1, required: true },
        startAt: { type: Date, required: true },
        endAt: { type: Date, required: true },
        charge: { type: Number, min: 0, default: 0 },
        /** What made up the charge, e.g. ["Weekend +10%"], shown on the confirmation. */
        chargeNotes: { type: [String], default: [] },
        payment: {
            method: { type: String, enum: ['wallet', 'counter'], default: 'counter' },
            status: { type: String, enum: ['pending', 'paid', 'refunded'], default: 'pending' }
        },
        status: {
            type: String,
            enum: ['booked', 'seated', 'completed', 'cancelled'],
            default: 'booked',
            index: true
        },
        customerName: { type: String, default: '' },
        customerPhone: { type: String, default: '' }
    },
    { collection: 'food_table_bookings', timestamps: true }
);

tableBookingSchema.index({ tableId: 1, startAt: 1 });

export const FoodTableBooking = mongoose.model('FoodTableBooking', tableBookingSchema);
