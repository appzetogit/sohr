import { useEffect, useState } from "react"
import { Save, Loader2, Hotel, ShieldCheck, QrCode, Store } from "lucide-react"
import { Button } from "@food/components/ui/button"
import { adminAPI } from "@food/api"
import { toast } from "sonner"

const debugError = (...args) => {}

// Used only when the API returns nothing for a field, so every input is controlled.
const DEFAULTS = {
  hotel: {
    enabled: true,
    verificationMode: "qr",
    defaultRadiusMeters: 100,
    maxGpsAccuracyMeters: 100,
    sessionHours: 3,
    inHotelDeliveryBy: "hotel_staff",
    freeDeliveryFundedBy: "platform",
    freeDeliveryPlatformSharePercent: 50,
    promoCreators: "both",
    maxMerchantDiscountPercent: 50,
  },
  kyc: {
    requiredFor: "features_only",
    requireOwnerPan: true,
    requireOwnerAadhaar: true,
    requireBusinessProof: true,
    allowedBusinessProofs: ["MSME", "HOTEL_AGREEMENT"],
    agreementExpiryAction: "lock",
    reminderDays: [15, 3],
  },
  selfOrder: {
    enabled: true,
    commissionMode: "platform_cut",
    commissionPercent: 10,
    allowedPaymentModes: ["cash", "upi", "room_bill"],
  },
}

// Number limits from the backend validation: [min, max, integer?]
const NUMBER_RULES = {
  "hotel.defaultRadiusMeters": [10, 2000, true, "Default hotel radius"],
  "hotel.maxGpsAccuracyMeters": [5, 1000, true, "Max GPS accuracy"],
  "hotel.sessionHours": [1, 48, true, "Session length"],
  "hotel.freeDeliveryPlatformSharePercent": [0, 100, false, "Platform share"],
  "hotel.maxMerchantDiscountPercent": [0, 100, false, "Max merchant discount"],
  "selfOrder.commissionPercent": [0, 100, false, "Self-order commission"],
}

function toForm(settings) {
  const s = settings || {}
  const hotel = { ...DEFAULTS.hotel, ...(s.hotel || {}) }
  const kyc = { ...DEFAULTS.kyc, ...(s.kyc || {}) }
  const selfOrder = { ...DEFAULTS.selfOrder, ...(s.selfOrder || {}) }
  return {
    hotel: {
      ...hotel,
      defaultRadiusMeters: String(hotel.defaultRadiusMeters ?? ""),
      maxGpsAccuracyMeters: String(hotel.maxGpsAccuracyMeters ?? ""),
      sessionHours: String(hotel.sessionHours ?? ""),
      freeDeliveryPlatformSharePercent: String(hotel.freeDeliveryPlatformSharePercent ?? ""),
      maxMerchantDiscountPercent: String(hotel.maxMerchantDiscountPercent ?? ""),
    },
    kyc: {
      ...kyc,
      allowedBusinessProofs: Array.isArray(kyc.allowedBusinessProofs) ? kyc.allowedBusinessProofs : [],
      reminderDays: Array.isArray(kyc.reminderDays) ? kyc.reminderDays.join(", ") : "",
    },
    selfOrder: {
      ...selfOrder,
      commissionPercent: String(selfOrder.commissionPercent ?? ""),
      allowedPaymentModes: Array.isArray(selfOrder.allowedPaymentModes) ? selfOrder.allowedPaymentModes : [],
    },
  }
}

function Toggle({ checked, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
        checked ? "bg-orange-600" : "bg-slate-300"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
          checked ? "translate-x-6" : "translate-x-1"
        }`}
      />
    </button>
  )
}

function ToggleField({ label, help, checked, onChange }) {
  return (
    <div className="flex items-start justify-between gap-4 md:col-span-2">
      <div>
        <p className="text-sm font-medium text-slate-800">{label}</p>
        {help && <p className="text-xs text-slate-500 mt-0.5">{help}</p>}
      </div>
      <Toggle checked={Boolean(checked)} onChange={onChange} label={label} />
    </div>
  )
}

function SelectField({ label, help, value, onChange, options }) {
  return (
    <div>
      <label className="block text-sm text-slate-600 mb-1">{label}</label>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full border border-slate-200 rounded-lg px-3 py-2 bg-white"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {help && <p className="text-xs text-slate-500 mt-1">{help}</p>}
    </div>
  )
}

function NumberField({ label, help, value, onChange, suffix, placeholder }) {
  return (
    <div>
      <label className="block text-sm text-slate-600 mb-1">{label}</label>
      <div className="relative">
        <input
          value={value}
          onChange={(e) => onChange(String(e.target.value ?? "").replace(/[^\d.]/g, ""))}
          inputMode="decimal"
          placeholder={placeholder}
          className={`w-full border border-slate-200 rounded-lg pl-3 py-2 ${suffix ? "pr-14" : "pr-3"}`}
        />
        {suffix && (
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">{suffix}</span>
        )}
      </div>
      {help && <p className="text-xs text-slate-500 mt-1">{help}</p>}
    </div>
  )
}

function CheckboxGroup({ label, help, options, value, onChange }) {
  const selected = new Set(value || [])
  const toggle = (v) => {
    const next = new Set(selected)
    if (next.has(v)) next.delete(v)
    else next.add(v)
    onChange(options.map((o) => o.value).filter((o) => next.has(o)))
  }
  return (
    <div className="md:col-span-2">
      <p className="block text-sm text-slate-600 mb-1">{label}</p>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => {
          const on = selected.has(o.value)
          return (
            <button
              key={o.value}
              type="button"
              onClick={() => toggle(o.value)}
              className={`px-3 py-1.5 rounded-lg border text-sm font-medium transition-colors ${
                on ? "border-orange-500 bg-orange-50 text-orange-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {o.label}
            </button>
          )
        })}
      </div>
      {help && <p className="text-xs text-slate-500 mt-1">{help}</p>}
    </div>
  )
}

function SectionCard({ icon: Icon, title, description, children }) {
  return (
    <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
      <div className="p-6">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-9 h-9 rounded-lg bg-orange-100 flex items-center justify-center shrink-0">
            <Icon className="w-5 h-5 text-orange-600" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-slate-900">{title}</h2>
            <p className="text-sm text-slate-500 mt-0.5">{description}</p>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-5">{children}</div>
      </div>
    </div>
  )
}

export default function MerchantProgramSettings() {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState(() => toForm(null))

  const fetchSettings = async () => {
    try {
      setLoading(true)
      const res = await adminAPI.getMerchantProgramSettings()
      setForm(toForm(res?.data?.data?.settings))
    } catch (e) {
      debugError("Error fetching merchant program settings:", e)
      toast.error(e?.response?.data?.message || "Failed to load merchant program settings")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchSettings()
  }, [])

  const set = (section, key) => (value) => {
    setForm((prev) => ({ ...prev, [section]: { ...prev[section], [key]: value } }))
  }

  const buildBody = () => {
    const errors = []
    const num = (section, key) => {
      const [min, max, integer, label] = NUMBER_RULES[`${section}.${key}`]
      const raw = form[section][key]
      const n = Number(raw)
      if (raw === "" || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
        errors.push(`${label} must be ${integer ? "a whole number " : ""}between ${min} and ${max}`)
      }
      return n
    }

    const reminderDays = String(form.kyc.reminderDays || "")
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number)
    if (reminderDays.some((d) => !Number.isInteger(d) || d < 0)) {
      errors.push("Reminder days must be whole numbers, separated by commas")
    }
    if (!form.kyc.allowedBusinessProofs.length) {
      errors.push("Allow at least one business proof")
    }
    if (!form.selfOrder.allowedPaymentModes.length) {
      errors.push("Allow at least one self-order payment mode")
    }

    const body = {
      hotel: {
        enabled: Boolean(form.hotel.enabled),
        verificationMode: form.hotel.verificationMode,
        defaultRadiusMeters: num("hotel", "defaultRadiusMeters"),
        maxGpsAccuracyMeters: num("hotel", "maxGpsAccuracyMeters"),
        sessionHours: num("hotel", "sessionHours"),
        inHotelDeliveryBy: form.hotel.inHotelDeliveryBy,
        freeDeliveryFundedBy: form.hotel.freeDeliveryFundedBy,
        freeDeliveryPlatformSharePercent:
          form.hotel.freeDeliveryFundedBy === "split"
            ? num("hotel", "freeDeliveryPlatformSharePercent")
            : Number(form.hotel.freeDeliveryPlatformSharePercent) || 0,
        promoCreators: form.hotel.promoCreators,
        maxMerchantDiscountPercent: num("hotel", "maxMerchantDiscountPercent"),
      },
      kyc: {
        requiredFor: form.kyc.requiredFor,
        requireOwnerPan: Boolean(form.kyc.requireOwnerPan),
        requireOwnerAadhaar: Boolean(form.kyc.requireOwnerAadhaar),
        requireBusinessProof: Boolean(form.kyc.requireBusinessProof),
        allowedBusinessProofs: form.kyc.allowedBusinessProofs,
        agreementExpiryAction: form.kyc.agreementExpiryAction,
        reminderDays: [...new Set(reminderDays)].sort((a, b) => b - a),
      },
      selfOrder: {
        enabled: Boolean(form.selfOrder.enabled),
        commissionMode: form.selfOrder.commissionMode,
        commissionPercent: num("selfOrder", "commissionPercent"),
        allowedPaymentModes: form.selfOrder.allowedPaymentModes,
      },
    }
    return { body, errors }
  }

  const handleSave = async () => {
    const { body, errors } = buildBody()
    if (errors.length) {
      toast.error(errors[0])
      return
    }
    try {
      setSaving(true)
      const res = await adminAPI.saveMerchantProgramSettings(body)
      toast.success("Merchant program settings saved")
      const saved = res?.data?.data?.settings
      if (saved) setForm(toForm(saved))
    } catch (e) {
      debugError("Error saving merchant program settings:", e)
      toast.error(e?.response?.data?.message || "Failed to save merchant program settings")
    } finally {
      setSaving(false)
    }
  }

  const { hotel, kyc, selfOrder } = form
  const pct = selfOrder.commissionPercent || "X"

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-3 mb-2">
              <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
                <Store className="w-6 h-6 text-white" />
              </div>
              <h1 className="text-2xl font-bold text-slate-900">Merchant Program</h1>
            </div>
            <p className="text-sm text-slate-600">
              Rules for hotel promo codes, merchant verification and guest self-orders.
            </p>
          </div>
          <Button
            onClick={handleSave}
            disabled={saving || loading}
            className="bg-orange-600 hover:bg-orange-700 text-white flex items-center gap-2"
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                <Save className="w-4 h-4" />
                Save Settings
              </>
            )}
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-orange-600" />
        </div>
      ) : (
        <div className="space-y-6">
          <SectionCard
            icon={Hotel}
            title="Hotel promo codes"
            description="Coupons that only work while the guest is inside the hotel."
          >
            <ToggleField
              label="Enable hotel promo codes"
              help="When off, hotel-only coupons stop working everywhere."
              checked={hotel.enabled}
              onChange={set("hotel", "enabled")}
            />
            <SelectField
              label="How we check the guest is in the hotel"
              help="QR scan is safest. GPS works without a QR stand but can be less precise."
              value={hotel.verificationMode}
              onChange={set("hotel", "verificationMode")}
              options={[
                { value: "qr", label: "QR scan (safest)" },
                { value: "gps", label: "Phone GPS" },
                { value: "qr_or_gps", label: "Either QR or GPS" },
              ]}
            />
            <NumberField
              label="Default hotel radius"
              help="How close to the hotel the guest must be for GPS (10–2000 m). Each coupon can override it."
              value={hotel.defaultRadiusMeters}
              onChange={set("hotel", "defaultRadiusMeters")}
              suffix="meters"
              placeholder="e.g. 150"
            />
            <NumberField
              label="Max GPS accuracy"
              help="Reject GPS readings less precise than this (5–1000 m). Lower = stricter."
              value={hotel.maxGpsAccuracyMeters}
              onChange={set("hotel", "maxGpsAccuracyMeters")}
              suffix="meters"
              placeholder="e.g. 50"
            />
            <NumberField
              label="Session length"
              help="After one successful check, the guest stays 'in the hotel' for this long (1–48 h)."
              value={hotel.sessionHours}
              onChange={set("hotel", "sessionHours")}
              suffix="hours"
              placeholder="e.g. 12"
            />
            <SelectField
              label="Who delivers inside the hotel"
              help="Hotel staff take food to the room, or our rider goes up to the room."
              value={hotel.inHotelDeliveryBy}
              onChange={set("hotel", "inHotelDeliveryBy")}
              options={[
                { value: "hotel_staff", label: "Hotel staff" },
                { value: "rider", label: "Our rider" },
              ]}
            />
            <SelectField
              label="Who pays for free delivery"
              help="Cost of the delivery fee when a hotel coupon gives free delivery."
              value={hotel.freeDeliveryFundedBy}
              onChange={set("hotel", "freeDeliveryFundedBy")}
              options={[
                { value: "platform", label: "Platform" },
                { value: "restaurant", label: "Restaurant (deducted from payout)" },
                { value: "split", label: "Split between both" },
              ]}
            />
            {hotel.freeDeliveryFundedBy === "split" ? (
              <NumberField
                label="Platform share of delivery fee"
                help="The platform pays this %, the restaurant pays the rest (0–100)."
                value={hotel.freeDeliveryPlatformSharePercent}
                onChange={set("hotel", "freeDeliveryPlatformSharePercent")}
                suffix="%"
                placeholder="e.g. 50"
              />
            ) : (
              <div className="hidden md:block" />
            )}
            <SelectField
              label="Who can create hotel promo codes"
              help="Restaurants create their own, only admins create them, or both."
              value={hotel.promoCreators}
              onChange={set("hotel", "promoCreators")}
              options={[
                { value: "merchant", label: "Merchants only" },
                { value: "admin", label: "Admins only" },
                { value: "both", label: "Merchants and admins" },
              ]}
            />
            <NumberField
              label="Max merchant discount"
              help="Highest discount % a restaurant may give on its own hotel codes (0–100)."
              value={hotel.maxMerchantDiscountPercent}
              onChange={set("hotel", "maxMerchantDiscountPercent")}
              suffix="%"
              placeholder="e.g. 50"
            />
          </SectionCard>

          <SectionCard
            icon={ShieldCheck}
            title="Merchant verification (KYC)"
            description="Which documents a restaurant owner must submit, and what is locked until they are approved."
          >
            <SelectField
              label="Verification is required"
              help="Only to unlock hotel features, or before the restaurant can take any order."
              value={kyc.requiredFor}
              onChange={set("kyc", "requiredFor")}
              options={[
                { value: "features_only", label: "Only to unlock hotel features" },
                { value: "go_live", label: "Before the restaurant can take any order" },
              ]}
            />
            <SelectField
              label="When the hotel agreement expires"
              help="Lock hotel features until a new agreement is approved, or just keep reminding."
              value={kyc.agreementExpiryAction}
              onChange={set("kyc", "agreementExpiryAction")}
              options={[
                { value: "lock", label: "Lock hotel features" },
                { value: "remind_only", label: "Only send reminders" },
              ]}
            />
            <ToggleField
              label="Require owner PAN"
              help="Owner must upload a PAN card and enter the PAN number."
              checked={kyc.requireOwnerPan}
              onChange={set("kyc", "requireOwnerPan")}
            />
            <ToggleField
              label="Require owner Aadhaar"
              help="Owner must upload Aadhaar. We only keep the last 4 digits."
              checked={kyc.requireOwnerAadhaar}
              onChange={set("kyc", "requireOwnerAadhaar")}
            />
            <ToggleField
              label="Require business proof"
              help="Owner must upload one of the allowed business proofs below."
              checked={kyc.requireBusinessProof}
              onChange={set("kyc", "requireBusinessProof")}
            />
            <CheckboxGroup
              label="Allowed business proofs"
              help="At least one must be allowed."
              value={kyc.allowedBusinessProofs}
              onChange={set("kyc", "allowedBusinessProofs")}
              options={[
                { value: "MSME", label: "MSME / Udyam certificate" },
                { value: "HOTEL_AGREEMENT", label: "Hotel agreement" },
              ]}
            />
            <div className="md:col-span-2">
              <label className="block text-sm text-slate-600 mb-1">Agreement expiry reminders</label>
              <input
                value={kyc.reminderDays}
                onChange={(e) => set("kyc", "reminderDays")(String(e.target.value ?? "").replace(/[^\d,\s]/g, ""))}
                placeholder="e.g. 30, 7, 1"
                className="w-full border border-slate-200 rounded-lg px-3 py-2"
              />
              <p className="text-xs text-slate-500 mt-1">
                Remind the merchant this many days before the hotel agreement ends. Separate with commas.
              </p>
            </div>
          </SectionCard>

          <SectionCard
            icon={QrCode}
            title="Guest self-orders"
            description="Guests scan a QR code at the hotel or table and order directly from the restaurant."
          >
            <ToggleField
              label="Enable guest self-orders"
              help="When off, QR self-ordering is hidden for every restaurant."
              checked={selfOrder.enabled}
              onChange={set("selfOrder", "enabled")}
            />
            <SelectField
              label="Commission on self-orders"
              help={`Platform keeps ${pct}% (deducted from merchant payout), or merchant earns ${pct}% (added to payout).`}
              value={selfOrder.commissionMode}
              onChange={set("selfOrder", "commissionMode")}
              options={[
                { value: "platform_cut", label: `Platform keeps ${pct}%` },
                { value: "merchant_earns", label: `Merchant earns ${pct}%` },
              ]}
            />
            <NumberField
              label="Commission percent"
              help="The X% used above (0–100)."
              value={selfOrder.commissionPercent}
              onChange={set("selfOrder", "commissionPercent")}
              suffix="%"
              placeholder="e.g. 5"
            />
            <CheckboxGroup
              label="Allowed payment modes"
              help="How guests can pay for a self-order. At least one is required."
              value={selfOrder.allowedPaymentModes}
              onChange={set("selfOrder", "allowedPaymentModes")}
              options={[
                { value: "cash", label: "Cash" },
                { value: "upi", label: "UPI" },
                { value: "room_bill", label: "Add to room bill" },
              ]}
            />
          </SectionCard>

          <div className="flex justify-end">
            <Button
              onClick={handleSave}
              disabled={saving || loading}
              className="bg-orange-600 hover:bg-orange-700 text-white flex items-center gap-2"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              {saving ? "Saving..." : "Save Settings"}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
