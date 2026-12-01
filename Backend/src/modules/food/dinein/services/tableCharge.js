const IST_OFFSET_MS = 330 * 60 * 1000;

/** Day (YYYY-MM-DD), weekday (0=Sun) and minutes-after-midnight of `date` in India time. */
export function istParts(date) {
    const d = new Date(new Date(date).getTime() + IST_OFFSET_MS);
    return { day: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

const toMinutes = (hhmm) => {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};

/**
 * Table booking charge at `startAt`: the table's base charge plus each surcharge that applies
 * (weekend, peak hours, festival day). Surcharges add up, they do not compound.
 */
export function computeTableCharge(baseCharge, rules = {}, startAt = new Date()) {
    const base = Math.max(0, Number(baseCharge) || 0);
    const { day, weekday, minutes } = istParts(startAt);
    const notes = [];
    let percent = 0;
    const add = (p, label) => {
        if (Number(p) > 0) {
            percent += Number(p);
            notes.push(`${label} +${Number(p)}%`);
        }
    };
    if (weekday === 0 || weekday === 6) add(rules.weekendExtraPercent, 'Weekend');
    const from = toMinutes(rules.peakStart);
    const to = toMinutes(rules.peakEnd);
    if (from != null && to != null && from !== to) {
        // A window like 22:00–02:00 wraps past midnight.
        const inPeak = from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
        if (inPeak) add(rules.peakExtraPercent, 'Peak hours');
    }
    const festival = (rules.festivals || []).find((f) => f?.date === day);
    if (festival) add(festival.extraPercent, festival.name || 'Festival');
    const charge = Math.round(base * (1 + percent / 100) * 100) / 100;
    return { charge, notes: base > 0 ? notes : [] };
}
