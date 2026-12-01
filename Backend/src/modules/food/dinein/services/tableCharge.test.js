import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTableCharge, istParts } from './tableCharge.js';

const rules = { weekendExtraPercent: 10, peakStart: '19:00', peakEnd: '22:00', peakExtraPercent: 20, festivals: [{ date: '2026-12-25', name: 'Christmas', extraPercent: 50 }] };

test('IST day and time', () => {
    // 2026-12-01 14:00 UTC = 19:30 IST, a Tuesday
    assert.deepEqual(istParts('2026-12-01T14:00:00Z'), { day: '2026-12-01', weekday: 2, minutes: 19 * 60 + 30 });
});

test('weekday off-peak is the base charge', () => {
    assert.deepEqual(computeTableCharge(200, rules, '2026-12-01T06:30:00Z'), { charge: 200, notes: [] });
});

test('surcharges add up: Christmas Friday at peak', () => {
    // 2026-12-25 is a Friday; 14:00 UTC = 19:30 IST
    const r = computeTableCharge(200, rules, '2026-12-25T14:00:00Z');
    assert.equal(r.charge, 340);
    assert.deepEqual(r.notes, ['Peak hours +20%', 'Christmas +50%']);
});

test('weekend', () => {
    assert.equal(computeTableCharge(100, rules, '2026-12-05T06:30:00Z').charge, 110); // Saturday
});

test('peak window wrapping midnight', () => {
    const r = computeTableCharge(100, { peakStart: '22:00', peakEnd: '02:00', peakExtraPercent: 10 }, '2026-12-01T19:30:00Z'); // 01:00 IST
    assert.equal(r.charge, 110);
});

test('free table stays free', () => {
    assert.deepEqual(computeTableCharge(0, rules, '2026-12-25T14:00:00Z'), { charge: 0, notes: [] });
});
