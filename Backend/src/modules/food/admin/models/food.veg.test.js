import test from 'node:test';
import assert from 'node:assert/strict';
import { FoodItem, updateMakesNonVeg } from './food.model.js';

test('new food defaults to Veg and Non-Veg fails validation', async () => {
    const base = { name: 'Paneer Tikka', restaurantId: '6ace26279233758a365aeb1f', price: 100 };
    assert.equal(new FoodItem(base).foodType, 'Veg');
    const err = new FoodItem({ ...base, foodType: 'Non-Veg' }).validateSync();
    assert.match(err?.errors?.foodType?.message || '', /pure veg/);
});

test('update queries that set non-veg are caught in any spelling', () => {
    for (const v of ['Non-Veg', 'non-veg', 'NON VEG', 'non_veg']) {
        assert.equal(updateMakesNonVeg({ $set: { foodType: v } }), true, v);
        assert.equal(updateMakesNonVeg({ foodType: v }), true, v);
    }
    assert.equal(updateMakesNonVeg({ $set: { foodType: 'Veg', price: 5 } }), false);
    assert.equal(updateMakesNonVeg({ $set: { price: 5 } }), false);
});
