# Spec: Referral Order Commission, Hotel-Locked Promo Codes, Merchant KYC & Self-Ordering

Status: **Built (backend + web panels), 2026-12-01. Open questions in §5 are now admin settings.**
Date: 2026-11-30
Scope: Backend (`Backend/src`), User app, Merchant (restaurant) app, Admin panel

---

## 0. Requirements (as received)

1. A referrer earns **5% commission on every order** placed by a user they referred.
2. **Merchant promo code:** a promo code works only when the customer is **sitting at the same hotel location**. Outside the hotel the code is not applied. Orders inside the hotel get **free delivery**.
3. **Merchant verification:** a merchant account must upload **MSME certificate *or* hotel agreement paper**, plus the hotel owner's **Aadhaar and PAN**. Once verified, the merchant can **place food orders in the same hotel by themselves**, on a **10% commission model**.

## 1. Assumptions (change these if §5 answers differ)

| # | Assumption |
|---|---|
| A1 | The 5% referral is **funded by the platform** (taken from the platform's commission, not added to the customer's bill or deducted from the restaurant). |
| A2 | The 5% is calculated on the **item subtotal** (after the restaurant's own discounts, before tax, delivery fee, packaging and platform-funded coupons). |
| A3 | The referral commission is earned only on orders that reach `delivered`, and is reversed if that order is later refunded. |
| A4 | "Merchant" = the restaurant/hotel account that already exists in `FoodRestaurant`. No new account type. |
| A5 | "10% commission model" = the **platform keeps 10%** of the merchant's order value on verified merchant orders. |
| A6 | "Inside the hotel" is proven by a **QR code scan** at the table/room, with GPS distance as a fallback check. |

---

## 2. Feature 1 — 5% referral commission on every order

### 2.1 What exists today
- `core/users/user.model.js` holds `referralCode`, `referredBy`, `referralCount`.
- `admin/models/referralSettings.model.js` (`FoodReferralSettings`) pays a **one-time flat signup reward** (`referralRewardUser`).
- `admin/models/referralLog.model.js` logs one credit per referee per role.
- `core/payments/wallet.service.js` → `creditWallet({ entityType, entityId, amount, description, category, orderId, metadata })` and `debitWallet(...)`.

The signup reward is kept unchanged. The per-order commission is added next to it.

### 2.2 Data model changes

**`FoodReferralSettings`** — new fields:
```js
referralOrderCommissionEnabled: { type: Boolean, default: false },
referralOrderCommissionPercent: { type: Number, min: 0, max: 100, default: 5 },
referralOrderCommissionMaxPerOrder: { type: Number, min: 0, default: null },   // null = no cap
referralOrderCommissionValidityDays: { type: Number, min: 0, default: null }, // null = lifetime; counted from referee signup
referralOrderCommissionMinOrderValue: { type: Number, min: 0, default: 0 }
```

**New model `FoodReferralEarning`** (`admin/models/referralEarning.model.js`, collection `food_referral_earnings`):
```js
{
  orderId:      { type: ObjectId, ref: 'FoodOrder', required: true, unique: true }, // idempotency
  referrerId:   { type: ObjectId, required: true, index: true },
  refereeId:    { type: ObjectId, required: true, index: true },
  baseAmount:   { type: Number, required: true },   // subtotal the % was applied to
  percent:      { type: Number, required: true },   // snapshot of the setting at credit time
  amount:       { type: Number, required: true },
  status:       { type: String, enum: ['credited', 'reversed', 'skipped'], index: true },
  skipReason:   { type: String, default: '' },      // e.g. 'self_referral', 'expired', 'below_min'
  walletTxnId:  { type: String, default: null },
  reversedAt:   { type: Date }
}
// index: { referrerId: 1, createdAt: -1 }
```

### 2.3 Flow
1. An order moves to `orderStatus: 'delivered'`. This happens in several places in `orders/services/order.service.js` (rider completion, stale-order sweep, etc.). **Step 1 of the build:** route all of them through one `onOrderDelivered(order)` helper, so post-delivery side effects run exactly once.
2. `onOrderDelivered` queues a `referral-commission` job (`src/queues/`). Doing it async means a wallet failure never blocks delivery.
3. The job:
   - Loads the customer. If there is no `referredBy` → stop.
   - Loads settings. Stops (records `skipped` + reason) if commission is disabled, the order is below the minimum, the validity window has passed, or the referrer is blocked/deleted.
   - **Fraud checks** → `skipped`: the referrer and referee share a phone, device ID or payment instrument; the referrer is the order's own restaurant owner.
   - `amount = round2(min(baseAmount × percent / 100, maxPerOrder))`.
   - Inserts `FoodReferralEarning` first (the unique `orderId` makes retries safe), then `creditWallet({ entityType: 'user', entityId: referrerId, amount, category: 'referral_commission', orderId })`, then stores `walletTxnId`.
   - Sends a push notification to the referrer: "You earned ₹X from your friend's order."
4. **Refund / reversal:** `applyCancellationRefund` (or any refund after delivery) checks for an earning with `status: 'credited'`. If one exists → `debitWallet(...)` the same amount, set `status: 'reversed'`. If the referrer's balance is too low, record a negative balance or an admin-recoverable due (see Q4).

### 2.4 Accounting
- The platform-earnings report (`foodTransaction.service.js`) gets a new deduction line `referralCommission`, so platform net = commission − referral payouts.
- Restaurant payout is **unchanged** (per A1).

### 2.5 APIs
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/v1/food/user/referral/earnings?page=` | User | List of earnings + totals (lifetime, this month) |
| GET | `/api/v1/food/user/referral/summary` | User | Code, share link, referred-friends count, total earned |
| GET/PUT | `/api/v1/food/admin/referral-settings` | Admin | Existing endpoint; add the new fields + validator |
| GET | `/api/v1/food/admin/referral-earnings` | Admin | Filter by referrer, status, date; export CSV |

### 2.6 App UI
- **User app:** "Refer & Earn" screen shows "Earn 5% on every order your friends place", the earnings list, and the total.
- **Admin:** the settings form gets the new fields; new "Referral earnings" report page.

---

## 3. Feature 2 — Hotel-locked promo code with free delivery

### 3.1 What exists today
- `admin/models/offer.model.js` (`FoodOffer`): coupon code, discount type/value, restaurant scope, limits, `createdByRole: ADMIN | RESTAURANT`, who bears the cost.
- `orders/services/order-pricing.service.js` → `calculateOrderPricing()` validates `dto.couponCode` (≈ line 385) and computes the delivery fee via `resolveUserDeliveryFee()`.
- The restaurant has a GeoJSON `location.coordinates` `[lng, lat]`. The order has `deliveryAddress.location` (2dsphere index).

### 3.2 Data model changes

**`FoodOffer`** — new fields:
```js
locationLock: {
  enabled:      { type: Boolean, default: false },
  restaurantId: { type: ObjectId, ref: 'FoodRestaurant' },  // the hotel; required when enabled
  radiusMeters: { type: Number, min: 10, max: 1000, default: 100 },
  requireQr:    { type: Boolean, default: true }
},
freeDelivery: { type: Boolean, default: false }
```
Merchants create these from the merchant app (`createdByRole: 'RESTAURANT'`). `locationLock.restaurantId` is forced to their own restaurant.

**New model `FoodHotelSpot`** (`restaurant/models/hotelSpot.model.js`): one row per table or room QR.
```js
{ restaurantId, label: 'Room 204' | 'Table 7', type: 'room'|'table'|'lobby', qrSecret, isActive }
```

**`FoodOrder`** — new fields:
```js
inHotel: {
  restaurantId: ObjectId,
  spotId:       ObjectId,      // room/table from QR
  verifiedBy:   { type: String, enum: ['qr', 'gps'] },
  distanceMeters: Number
}
```

### 3.3 QR code
- The merchant app has "Hotel spots → Add room/table". The backend generates a QR containing a URL such as `https://<app-domain>/h/<restaurantId>/<spotId>?sig=<HMAC(restaurantId|spotId, qrSecret)>`.
- Scanning it opens the user app (deep link) in **in-hotel mode**: the delivery address is set to "Room 204, <Hotel>", and the app keeps a short-lived `hotelSessionToken` (signed JWT, 3 h expiry) containing `{ restaurantId, spotId }`.
- The merchant can print or download the QR sheets (PDF) and regenerate a QR if it leaks. Regenerating rotates `qrSecret`, which invalidates the old codes.

### 3.4 Validation (inside `calculateOrderPricing`)
When the applied offer has `locationLock.enabled`:
1. **Restaurant match:** the order's `restaurantId` must equal `locationLock.restaurantId`. Otherwise → `COUPON_WRONG_RESTAURANT`.
2. **Presence check:**
   - If `requireQr`: `dto.hotelSessionToken` must be valid and unexpired, for the same `restaurantId`. Otherwise → `COUPON_HOTEL_ONLY`.
   - If not `requireQr`: the device's **live GPS** (`dto.deviceLocation`, sent at checkout, not the saved address) must be within `radiusMeters` of the hotel (haversine). Reject if the GPS accuracy reported by the device is worse than 100 m.
3. **Pass:** apply the discount as normal. If `freeDelivery`, set `deliveryFee = 0` and `deliveryFeeGst = 0`. Record the waived fee in `pricing.deliveryFeeWaived` so finance knows who bears it (per the offer's `adminBearPercentage` / `restaurantBearPercentage`).
4. **Fail:** coupon not applied. Return error code `COUPON_HOTEL_ONLY` with the message "This code is valid only when you're inside <Hotel name>. Scan the QR at your table or room." The rest of the cart still prices normally.
5. The check is **re-run at order placement**, not only at the "apply coupon" preview, so a user can't apply the code inside the hotel and then change the address.

### 3.5 In-hotel delivery
- Orders with `inHotel.spotId` skip the external rider dispatch, because hotel staff carry the food to the room or table. `dispatch` is marked `in_house`. **(Confirm — Q6.)**
- The merchant app's order card shows "🛎 Room 204" prominently.

### 3.6 APIs
| Method | Path | Who | Purpose |
|---|---|---|---|
| POST/GET/DELETE | `/api/v1/food/restaurant/hotel-spots` | Merchant | Manage rooms/tables, get QR |
| POST | `/api/v1/food/restaurant/hotel-spots/:id/rotate` | Merchant | Regenerate QR |
| POST | `/api/v1/food/public/hotel-session` | User | Exchange scanned QR (`restaurantId, spotId, sig`) for `hotelSessionToken` |
| POST/PUT | `/api/v1/food/restaurant/offers` | Merchant | Existing; accept `locationLock`, `freeDelivery` |
| POST | `/api/v1/food/user/orders/price` & `/orders` | User | Existing; accept `hotelSessionToken`, `deviceLocation` |

---

## 4. Feature 3 — Merchant verification (KYC) & self-ordering at 10%

### 4.1 What exists today
`restaurant/models/restaurant.model.js` already has `panNumber`, `panImage`, GST fields and image, FSSAI number/expiry/image, and `status: pending | approved | rejected`. Uploads go through `src/modules/uploads`.

### 4.2 Data model changes

**`FoodRestaurant`** — new `kyc` sub-document:
```js
kyc: {
  ownerName:        String,
  ownerPan:         { number: String /* stored encrypted */, image: String, verified: Boolean },
  ownerAadhaar: {
    last4:          String,          // ONLY the last 4 digits are stored
    maskedImage:    String,          // front/back with first 8 digits masked
    refId:          String,          // reference from DigiLocker / KYC provider
    verified:       Boolean
  },
  businessProofType: { type: String, enum: ['MSME', 'HOTEL_AGREEMENT'] },
  msme:             { udyamNumber: String, certificateImage: String },
  hotelAgreement:   { documentFile: String, validTill: Date },
  status:           { type: String, enum: ['not_submitted','submitted','approved','rejected','resubmit'], default: 'not_submitted', index: true },
  rejectionReason:  String,
  submittedAt: Date, reviewedAt: Date, reviewedBy: ObjectId
}
```

### 4.3 Aadhaar handling (legal requirement)
Under UIDAI regulations and the Aadhaar Act, a private platform **must not store the full Aadhaar number** or an unmasked Aadhaar image unless it is an authorised KUA. Therefore:
- **Preferred:** verify through **DigiLocker** or a licensed KYC API (e.g. Cashfree Verification Suite, Surepass, IDfy, Signzy). Store only `last4`, the provider `refId`, the verified name, and the result.
- **Fallback (manual):** the merchant uploads a **masked Aadhaar** (first 8 digits hidden). The app helps with an on-device mask before upload. Reject unmasked uploads during admin review.
- **PAN:** verify through the same provider's PAN API, and match the PAN name to the Aadhaar name. Store the PAN encrypted at rest (field-level AES, key in env).
- **Udyam (MSME):** verify the number through the provider's Udyam API where available. Otherwise an admin checks it manually.
- All KYC files go to a **private** storage bucket or folder (not the public `uploads/` that nginx serves), and are fetched only with signed, short-lived URLs by admins.

### 4.4 Flow
1. Merchant app → **"Verify your business"** wizard: owner details → PAN → Aadhaar (DigiLocker or masked upload) → MSME **or** hotel agreement → review & submit. `kyc.status = 'submitted'`.
2. Admin panel → **"Merchant KYC" queue**: view documents and provider results → Approve / Reject (reason) / Ask resubmit. The merchant is notified by push and SMS.
3. On approve: `kyc.status = 'approved'`. Unlocks:
   - going live / accepting orders (if the business decides KYC is required for that; see Q5),
   - creating hotel-locked promo codes (§3),
   - **self-ordering** (§4.5).
4. **Expiry:** if `hotelAgreement.validTill` passes, `kyc.status` → `resubmit` and the gated features lock again. A daily job checks this, with reminders 15 days and 3 days before expiry.

### 4.5 Self-ordering ("merchant orders food in the same hotel by self")
- The merchant app gets a **"New order for guest"** button: pick room/table (a `FoodHotelSpot`) → add menu items → choose payment (guest pays cash / UPI at the counter, or charge to room) → place.
- It creates a normal `FoodOrder` with:
  ```js
  orderType: 'MERCHANT_SELF',
  placedBy: { role: 'RESTAURANT', id: <merchant user id> },
  inHotel: { restaurantId, spotId, verifiedBy: 'merchant' },
  pricing.deliveryFee: 0
  ```
- The order can only be for the merchant's **own** restaurant, and only to its own hotel spots. The server enforces both.

### 4.6 10% commission
- Extend `FoodRestaurantCommission` with per-order-type rules:
  ```js
  rules: [{ orderType: 'MERCHANT_SELF', type: 'percentage', value: 10 }]
  ```
  Use `defaultCommission` when no rule matches.
- `restaurantFinance.service.js` / `shared/restaurantPayout.util.js` choose the rule by `order.orderType` when computing `platformCommission`. The settlement and payout code needs no other change.
- If the guest paid the merchant directly (cash), the platform's 10% becomes a **receivable**: deduct it from the merchant's next payout, or debit the restaurant wallet.

### 4.7 APIs
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET/PUT | `/api/v1/food/restaurant/kyc` | Merchant | Get / save draft |
| POST | `/api/v1/food/restaurant/kyc/submit` | Merchant | Submit for review |
| POST | `/api/v1/food/restaurant/kyc/digilocker/init` & `/callback` | Merchant | Aadhaar via DigiLocker |
| GET | `/api/v1/food/admin/merchant-kyc?status=` | Admin | Review queue |
| POST | `/api/v1/food/admin/merchant-kyc/:restaurantId/decision` | Admin | approve / reject / resubmit |
| POST | `/api/v1/food/restaurant/orders/self` | Merchant | Place self-order (requires `kyc.status = approved`) |

Add a middleware `requireMerchantKyc` for the gated routes. Add a permission `MERCHANT_KYC_REVIEW` in `constants/permissions.js`.

---

## 5. Open questions → admin settings

As built (2026-12-01), every client decision is an **admin setting**, so nothing waits on the client's answers. The defaults are below; admin changes them without a deploy.

| # | Question | Where admin sets it | Default |
|---|---|---|---|
| Q1 | Who funds the 5% referral? | Referral Settings → `orderCommissionFundedBy` (platform / restaurant) | Platform |
| Q2 | Lifetime or capped? | Referral Settings → validity days, max orders, max ₹/order, max ₹/friend, min order | Off until enabled; 5%, lifetime, no caps |
| Q3 | Withdraw to bank or wallet only? | — (not built: user wallet has no bank withdrawal today) | Wallet credit only |
| Q4 | Refund after commission was spent? | Referral Settings → reverse on refund, allow negative balance | Reverse; allow negative |
| Q5 | 10%: platform's cut or merchant's earning? | Merchant Program → Guest self-orders → commission mode + % | Platform cut, 10% |
| Q6 | Who is the "merchant"? | — (built as the restaurant itself; a separate hotel-owner account type would be new work) | Restaurant itself |
| Q7 | KYC to go live, or only to unlock features? | Merchant Program → KYC → required for | Only to unlock features |
| Q8 | In-hotel delivery by staff or rider? | Merchant Program → Hotel → in-hotel delivery by | Hotel staff |
| Q9 | QR, GPS or both? | Merchant Program → Hotel → verification mode (+ radius, GPS accuracy, session hours) | QR only |
| Q10 | KYC provider? | — (not built: manual review of masked Aadhaar for now) | Manual admin review |

Also admin-set: who pays for free delivery (platform / restaurant / split %), who may create hotel-only codes (merchant / admin / both), max merchant discount %, which KYC documents are required, allowed business proofs, agreement-expiry action (lock / remind only) and reminder days, allowed guest-payment modes (cash / UPI / room bill).

---

## 6. Build order & estimate

| Phase | Work | Est. |
|---|---|---|
| 0 | Central `onOrderDelivered()` hook; `orderType` field on orders | 1 day |
| 1 | Referral commission: model, settings, queue job, reversal, user + admin APIs, app screens | 3–4 days |
| 2 | Merchant KYC: schema, private storage, provider integration, merchant wizard, admin queue, expiry job | 5–7 days |
| 3 | Hotel spots + QR + hotel session token | 2–3 days |
| 4 | Location-locked offers + free delivery in pricing; merchant offer UI | 2–3 days |
| 5 | Merchant self-ordering + 10% commission rule in finance/payout | 3–4 days |
| 6 | QA, fraud cases, reports | 3 days |

**Total ≈ 19–25 dev days** (backend + Flutter apps + admin), excluding KYC-provider onboarding time.

## 7. Test checklist
- Referral: commission credited once per order even if the job retries; not credited for cancelled orders; reversed on refund; self-referral blocked; settings change doesn't alter past earnings.
- Hotel promo: works with a valid QR; rejected with no QR or an expired token; rejected for a different restaurant; rejected when the address is changed after applying; a rotated QR stops working; delivery fee is 0 only when the promo passes.
- KYC: gated routes return 403 until approved; unmasked Aadhaar is never persisted; KYC files are not publicly reachable; agreement expiry re-locks features.
- Self-order: a merchant can't order for another restaurant or another hotel's spots; the 10% rule is applied in settlement; cash self-orders produce a receivable.
