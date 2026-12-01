import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMerchantProgramSettingsUpdate } from './services/programSettings.service.js';
import { validateCreateOfferDto } from '../admin/validators/offer.validator.js';
import { validateCalculateOrderDto } from '../orders/validators/order.validator.js';
import { validateReferralSettingsUpsertDto } from '../admin/validators/referralSettings.validator.js';
import { computeRestaurantOrderShare } from '../shared/restaurantPayout.util.js';

const RID = '64b7f0c2a1b2c3d4e5f60718';

test('merchant program settings: valid partial update becomes a flat $set', () => {
    const $set = buildMerchantProgramSettingsUpdate({
        hotel: { verificationMode: 'qr_or_gps', defaultRadiusMeters: '150', enabled: false },
        kyc: { requiredFor: 'go_live', allowedBusinessProofs: ['MSME'], reminderDays: '3, 15, x' },
        selfOrder: { commissionMode: 'merchant_earns', commissionPercent: 12.5, allowedPaymentModes: ['cash'] }
    });
    assert.deepEqual($set, {
        'hotel.verificationMode': 'qr_or_gps',
        'kyc.requiredFor': 'go_live',
        'selfOrder.commissionMode': 'merchant_earns',
        'hotel.defaultRadiusMeters': 150,
        'selfOrder.commissionPercent': 12.5,
        'hotel.enabled': false,
        'kyc.allowedBusinessProofs': ['MSME'],
        'kyc.reminderDays': [15, 3],
        'selfOrder.allowedPaymentModes': ['cash']
    });
});

test('merchant program settings: bad values are refused', () => {
    assert.throws(() => buildMerchantProgramSettingsUpdate({ hotel: { verificationMode: 'magic' } }), /Invalid value/);
    assert.throws(() => buildMerchantProgramSettingsUpdate({ selfOrder: { commissionPercent: 120 } }), /between 0 and 100/);
    assert.throws(() => buildMerchantProgramSettingsUpdate({ kyc: { allowedBusinessProofs: [] } }), /at least one business proof/);
    assert.throws(() => buildMerchantProgramSettingsUpdate({ selfOrder: { allowedPaymentModes: ['card'] } }), /payment mode/);
});

const baseOffer = {
    couponCode: 'hotel10',
    discountType: 'flat-price',
    discountValue: 50,
    restaurantScope: 'selected',
    restaurantId: RID
};

test('offer validator: hotel-only coupon is locked to its one restaurant', () => {
    const dto = validateCreateOfferDto({ ...baseOffer, hotelOnly: true, radiusMeters: 120, freeDelivery: true });
    assert.deepEqual(dto.locationLock, { enabled: true, restaurantId: RID, radiusMeters: 120 });
    assert.equal(dto.freeDelivery, true);
    assert.equal(dto.couponCode, 'HOTEL10');
});

test('offer validator: hotel-only needs exactly one restaurant', () => {
    assert.throws(
        () => validateCreateOfferDto({ ...baseOffer, restaurantScope: 'all', restaurantId: undefined, hotelOnly: true }),
        /exactly one restaurant/
    );
});

test('offer validator: ordinary coupons stay unlocked', () => {
    const dto = validateCreateOfferDto(baseOffer);
    assert.equal(dto.locationLock.enabled, false);
    assert.equal(dto.freeDelivery, false);
});

test('order validator: hotel token and live GPS pass through, bad GPS is refused', () => {
    const dto = validateCalculateOrderDto({
        items: [{ itemId: RID, name: 'Tea', price: 20, quantity: 1 }],
        restaurantId: RID,
        hotelSessionToken: 'abc',
        deviceLocation: { latitude: 18.5, longitude: 73.8, accuracy: 12 }
    });
    assert.equal(dto.hotelSessionToken, 'abc');
    assert.deepEqual(dto.deviceLocation, { latitude: 18.5, longitude: 73.8, accuracy: 12 });
    assert.throws(() =>
        validateCalculateOrderDto({
            items: [{ itemId: RID, name: 'Tea', price: 20, quantity: 1 }],
            restaurantId: RID,
            deviceLocation: { latitude: 200, longitude: 0 }
        })
    );
});

test('referral settings validator: per-order commission fields', () => {
    const dto = validateReferralSettingsUpsertDto({
        orderCommissionEnabled: 'true',
        orderCommissionPercent: '5',
        orderCommissionFundedBy: 'restaurant',
        orderCommissionValidityDays: 180
    });
    assert.equal(dto.orderCommissionEnabled, true);
    assert.equal(dto.orderCommissionPercent, 5);
    assert.equal(dto.orderCommissionFundedBy, 'restaurant');
    assert.equal(dto.orderCommissionValidityDays, 180);
    assert.throws(() => validateReferralSettingsUpsertDto({ orderCommissionPercent: 150 }), /exceed 100/);
    assert.throws(() => validateReferralSettingsUpsertDto({ orderCommissionFundedBy: 'customer' }));
});

test('payout: self-order under platform_cut is a deduction, normal orders never go negative', () => {
    const selfOrder = { orderType: 'MERCHANT_SELF', pricing: { subtotal: 500 } };
    assert.equal(computeRestaurantOrderShare(selfOrder, { amounts: { restaurantShare: -50 } }), -50);
    // Caller that did not select orderType: a negative stored share still identifies it.
    assert.equal(computeRestaurantOrderShare({ pricing: { subtotal: 500 } }, { amounts: { restaurantShare: -50 } }), -50);
    assert.equal(computeRestaurantOrderShare({ pricing: { subtotal: 100, restaurantCommission: 150 } }), 0);
});
