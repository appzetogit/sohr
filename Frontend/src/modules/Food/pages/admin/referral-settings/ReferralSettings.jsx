import { useEffect, useState } from "react"
import { Save, Loader2, Gift, Percent } from "lucide-react"
import { Button } from "@food/components/ui/button"
import { adminAPI } from "@food/api"
import { toast } from "sonner"

const debugError = (...args) => {}

// Plain number fields: "" means "not set" and is sent as 0.
const toNum = (v) => (v === "" || v === null || v === undefined ? 0 : Number(v))

const COMMISSION_DEFAULTS = {
  orderCommissionEnabled: false,
  orderCommissionPercent: "5",
  orderCommissionRepeatPercent: "1",
  orderCommissionFundedBy: "platform",
  orderCommissionValidityDays: "0",
  orderCommissionMaxOrders: "0",
  orderCommissionMaxPerOrder: "0",
  orderCommissionMaxPerReferee: "0",
  orderCommissionMinOrderValue: "0",
  orderCommissionReverseOnRefund: true,
  orderCommissionAllowNegativeBalance: false,
}

const COMMISSION_NUMBER_KEYS = [
  "orderCommissionPercent",
  "orderCommissionRepeatPercent",
  "orderCommissionValidityDays",
  "orderCommissionMaxOrders",
  "orderCommissionMaxPerOrder",
  "orderCommissionMaxPerReferee",
  "orderCommissionMinOrderValue",
]

// Maps the API document (or null when nothing is saved yet) to form state.
function fromServer(s) {
  const str = (v, fallback = "") => (v === null || v === undefined ? fallback : String(v))
  return {
    referralRewardUser: str(s?.referralRewardUser),
    referralRewardDelivery: str(s?.referralRewardDelivery),
    referralLimitUser: str(s?.referralLimitUser),
    referralLimitDelivery: str(s?.referralLimitDelivery),
    referralLinkUser: str(s?.referralLinkUser),
    referralLinkDelivery: str(s?.referralLinkDelivery),
    orderCommissionEnabled: s?.orderCommissionEnabled ?? COMMISSION_DEFAULTS.orderCommissionEnabled,
    orderCommissionFundedBy: s?.orderCommissionFundedBy || COMMISSION_DEFAULTS.orderCommissionFundedBy,
    orderCommissionReverseOnRefund:
      s?.orderCommissionReverseOnRefund ?? COMMISSION_DEFAULTS.orderCommissionReverseOnRefund,
    orderCommissionAllowNegativeBalance:
      s?.orderCommissionAllowNegativeBalance ?? COMMISSION_DEFAULTS.orderCommissionAllowNegativeBalance,
    ...Object.fromEntries(
      COMMISSION_NUMBER_KEYS.map((k) => [k, str(s?.[k], COMMISSION_DEFAULTS[k])]),
    ),
  }
}

function ToggleRow({ label, help, checked, onChange, disabled }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="text-sm font-medium text-slate-800">{label}</p>
        {help && <p className="text-xs text-slate-500 mt-0.5">{help}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${
          checked ? "bg-orange-600" : "bg-slate-300"
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
            checked ? "translate-x-6" : "translate-x-1"
          }`}
        />
      </button>
    </div>
  )
}

export default function ReferralSettings() {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [settings, setSettings] = useState(() => fromServer(null))

  const fetchSettings = async () => {
    try {
      setLoading(true)
      const res = await adminAPI.getReferralSettings()
      const s = res?.data?.data?.referralSettings
      setSettings(fromServer(res?.data?.success ? s : null))
    } catch (e) {
      debugError("Error fetching referral settings:", e)
      toast.error(e?.response?.data?.message || "Failed to load referral settings")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchSettings()
  }, [])

  const handleSave = async () => {
    const pct = toNum(settings.orderCommissionPercent)
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      toast.error("Commission percent must be between 0 and 100")
      return
    }
    const repeatPct = toNum(settings.orderCommissionRepeatPercent)
    if (!Number.isFinite(repeatPct) || repeatPct < 0 || repeatPct > 100) {
      toast.error("Later-order percent must be between 0 and 100")
      return
    }
    try {
      setSaving(true)
      const body = {
        referralRewardUser: toNum(settings.referralRewardUser),
        referralRewardDelivery: toNum(settings.referralRewardDelivery),
        referralLimitUser: toNum(settings.referralLimitUser),
        referralLimitDelivery: toNum(settings.referralLimitDelivery),
        referralLinkUser: String(settings.referralLinkUser || "").trim(),
        referralLinkDelivery: String(settings.referralLinkDelivery || "").trim(),
        isActive: true,
        orderCommissionEnabled: Boolean(settings.orderCommissionEnabled),
        orderCommissionPercent: pct,
        orderCommissionRepeatPercent: repeatPct,
        orderCommissionFundedBy: settings.orderCommissionFundedBy === "restaurant" ? "restaurant" : "platform",
        orderCommissionValidityDays: Math.floor(toNum(settings.orderCommissionValidityDays)),
        orderCommissionMaxOrders: Math.floor(toNum(settings.orderCommissionMaxOrders)),
        orderCommissionMaxPerOrder: toNum(settings.orderCommissionMaxPerOrder),
        orderCommissionMaxPerReferee: toNum(settings.orderCommissionMaxPerReferee),
        orderCommissionMinOrderValue: toNum(settings.orderCommissionMinOrderValue),
        orderCommissionReverseOnRefund: Boolean(settings.orderCommissionReverseOnRefund),
        orderCommissionAllowNegativeBalance: Boolean(settings.orderCommissionAllowNegativeBalance),
      }
      const res = await adminAPI.createOrUpdateReferralSettings(body)
      if (res?.data?.success) {
        toast.success("Referral settings saved successfully")
        const saved = res?.data?.data?.referralSettings
        if (saved) setSettings(fromServer(saved))
      } else {
        toast.error(res?.data?.message || "Failed to save referral settings")
      }
    } catch (e) {
      debugError("Error saving referral settings:", e)
      toast.error(e?.response?.data?.message || "Failed to save referral settings")
    } finally {
      setSaving(false)
    }
  }

  const onChange = (key) => (e) => {
    const v = String(e.target.value ?? "")
      .replace(/[^\d.]/g, "")
      .replace(/^0+(\d)/, "$1")
    setSettings((prev) => ({ ...prev, [key]: v }))
  }

  // Free-text fields (invite links). The numeric onChange above strips everything except
  // digits and dots, which would mangle a URL down to "..." as you type.
  const onChangeText = (key) => (e) => {
    setSettings((prev) => ({ ...prev, [key]: String(e.target.value ?? "") }))
  }

  const setValue = (key) => (value) => {
    setSettings((prev) => ({ ...prev, [key]: value }))
  }

  const commissionOff = !settings.orderCommissionEnabled

  const numberField = (key, label, help, placeholder, prefix) => (
    <div>
      <label className="block text-sm text-slate-600 mb-1">{label}</label>
      <div className="relative">
        {prefix && (
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400">{prefix}</span>
        )}
        <input
          value={settings[key]}
          onChange={onChange(key)}
          inputMode="decimal"
          disabled={commissionOff}
          className={`w-full border border-slate-200 rounded-lg py-2 pr-3 disabled:bg-slate-50 disabled:text-slate-400 ${prefix ? "pl-7" : "pl-3"}`}
          placeholder={placeholder}
        />
      </div>
      <p className="text-xs text-slate-500 mt-1">{help}</p>
    </div>
  )

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
            <Gift className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Referral Settings</h1>
        </div>
        <p className="text-sm text-slate-600">
          Configure referral reward amounts and maximum credits per referrer.
        </p>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="p-6">
          <div className="flex items-center justify-between mb-6">
            <div>
              <h2 className="text-xl font-bold text-slate-900">Configuration</h2>
              <p className="text-sm text-slate-500 mt-1">
                These values apply instantly to new referrals.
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

          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-orange-600" />
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="border border-slate-200 rounded-xl p-4">
                <h3 className="font-semibold text-slate-900 mb-3">User Referral</h3>
                <label className="block text-sm text-slate-600 mb-1">Reward amount (₹)</label>
                <input
                  value={settings.referralRewardUser}
                  onChange={onChange("referralRewardUser")}
                  inputMode="numeric"
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="e.g. 50"
                />
                <label className="block text-sm text-slate-600 mb-1 mt-3">Max credits per referrer</label>
                <input
                  value={settings.referralLimitUser}
                  onChange={onChange("referralLimitUser")}
                  inputMode="numeric"
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="e.g. 10"
                />
                <label className="block text-sm text-slate-600 mb-1 mt-3">Invite link</label>
                <input
                  value={settings.referralLinkUser}
                  onChange={onChangeText("referralLinkUser")}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="https://play.google.com/store/apps/details?id=your.user.app&referrer={code}"
                />
                <p className="text-xs text-slate-500 mt-1">
                  Use <code>{"{code}"}</code> where the referral code goes. Leave blank to share
                  the code only.
                </p>
              </div>

              <div className="border border-slate-200 rounded-xl p-4">
                <h3 className="font-semibold text-slate-900 mb-3">Delivery Partner Referral</h3>
                <label className="block text-sm text-slate-600 mb-1">Reward amount (₹)</label>
                <input
                  value={settings.referralRewardDelivery}
                  onChange={onChange("referralRewardDelivery")}
                  inputMode="numeric"
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="e.g. 2000"
                />
                <label className="block text-sm text-slate-600 mb-1 mt-3">Max credits per referrer</label>
                <input
                  value={settings.referralLimitDelivery}
                  onChange={onChange("referralLimitDelivery")}
                  inputMode="numeric"
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="e.g. 5"
                />
                <label className="block text-sm text-slate-600 mb-1 mt-3">Invite link</label>
                <input
                  value={settings.referralLinkDelivery}
                  onChange={onChangeText("referralLinkDelivery")}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2"
                  placeholder="https://play.google.com/store/apps/details?id=your.rider.app&referrer={code}"
                />
                <p className="text-xs text-slate-500 mt-1">
                  Use <code>{"{code}"}</code> where the referral code goes. Leave blank to share
                  the code only.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {!loading && (
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden mt-6">
          <div className="p-6">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-orange-100 flex items-center justify-center shrink-0">
                <Percent className="w-5 h-5 text-orange-600" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-slate-900">Earn on every order</h2>
                <p className="text-sm text-slate-500 mt-0.5">
                  The referrer earns a % of every order placed by the customer they invited. Saved
                  with the same &quot;Save Settings&quot; button above.
                </p>
              </div>
            </div>

            <div className="border border-slate-200 rounded-xl p-4 mt-4">
              <ToggleRow
                label="Turn on order commission"
                help="When off, referrers only get the one-time signup reward above."
                checked={Boolean(settings.orderCommissionEnabled)}
                onChange={setValue("orderCommissionEnabled")}
              />
            </div>

            <div
              className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mt-4 ${commissionOff ? "opacity-70" : ""}`}
            >
              {numberField(
                "orderCommissionPercent",
                "First order commission (%)",
                "Paid to the referrer on the invited customer's first order (0–100).",
                "e.g. 5",
              )}

              {numberField(
                "orderCommissionRepeatPercent",
                "Later orders commission (%)",
                "Paid on every order after the first, for as long as the referral lasts.",
                "e.g. 1",
              )}

              <div>
                <label className="block text-sm text-slate-600 mb-1">Who pays the commission</label>
                <select
                  value={settings.orderCommissionFundedBy}
                  onChange={(e) => setValue("orderCommissionFundedBy")(e.target.value)}
                  disabled={commissionOff}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 bg-white disabled:bg-slate-50 disabled:text-slate-400"
                >
                  <option value="platform">Platform (out of our commission)</option>
                  <option value="restaurant">Restaurant (deducted from its payout)</option>
                </select>
                <p className="text-xs text-slate-500 mt-1">Whose money the referrer is paid from.</p>
              </div>

              {numberField(
                "orderCommissionValidityDays",
                "Earn for how many days",
                "Counted from the invited customer's signup. 0 = forever.",
                "e.g. 90",
              )}

              {numberField(
                "orderCommissionMaxOrders",
                "Max orders per invited customer",
                "Only this many of their orders earn commission. 0 = unlimited.",
                "e.g. 10",
              )}

              {numberField(
                "orderCommissionMaxPerOrder",
                "Max commission per order",
                "Upper limit on a single order's commission. 0 = no cap.",
                "e.g. 50",
                "₹",
              )}

              {numberField(
                "orderCommissionMaxPerReferee",
                "Max total per invited customer",
                "Lifetime limit earned from one invited customer. 0 = no cap.",
                "e.g. 500",
                "₹",
              )}

              {numberField(
                "orderCommissionMinOrderValue",
                "Minimum order value",
                "Smaller orders earn nothing. 0 = any order counts.",
                "e.g. 199",
                "₹",
              )}
            </div>

            <div className={`border border-slate-200 rounded-xl p-4 mt-4 space-y-4 ${commissionOff ? "opacity-70" : ""}`}>
              <ToggleRow
                label="Take back commission on refund"
                help="If the order is cancelled or refunded, the commission is removed from the referrer's wallet."
                checked={Boolean(settings.orderCommissionReverseOnRefund)}
                onChange={setValue("orderCommissionReverseOnRefund")}
                disabled={commissionOff}
              />
              <ToggleRow
                label="Allow wallet to go negative"
                help="If the referrer already spent the commission, a refund may push their wallet below ₹0. When off, we only take back what is left."
                checked={Boolean(settings.orderCommissionAllowNegativeBalance)}
                onChange={setValue("orderCommissionAllowNegativeBalance")}
                disabled={commissionOff || !settings.orderCommissionReverseOnRefund}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
