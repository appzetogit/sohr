import { useNavigate } from "react-router-dom"
import { ArrowLeft, ShieldCheck, PowerOff, AlertCircle } from "lucide-react"

export const BUSINESS_VERIFICATION_PATH = "/food/restaurant/business-verification"

export const KYC_STATUS_META = {
  not_submitted: { label: "Not submitted", short: "To do", cls: "bg-gray-100 text-gray-700" },
  submitted: { label: "Under review", short: "Review", cls: "bg-amber-100 text-amber-800" },
  approved: { label: "Verified", short: "Verified", cls: "bg-green-100 text-green-700" },
  rejected: { label: "Rejected", short: "Rejected", cls: "bg-red-100 text-red-700" },
  resubmit: { label: "Changes needed", short: "Fix", cls: "bg-red-100 text-red-700" },
}

export const getKycStatusMeta = (status) => KYC_STATUS_META[status] || KYC_STATUS_META.not_submitted

/** Shown instead of a form when the feature needs approved business verification (KYC). */
export function KycRequiredCard({ feature = "this feature", status }) {
  const navigate = useNavigate()
  const meta = getKycStatusMeta(status)
  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 space-y-3">
      <div className="flex items-start gap-3">
        <div className="h-10 w-10 shrink-0 rounded-full bg-amber-100 flex items-center justify-center">
          <ShieldCheck className="w-5 h-5 text-amber-700" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-gray-900">Complete business verification first</p>
          <p className="text-xs text-gray-700 mt-1">
            To use {feature}, your business verification (KYC) must be approved by the admin.
          </p>
          {status ? (
            <span className={`inline-block mt-2 text-[11px] font-semibold px-2 py-0.5 rounded-full ${meta.cls}`}>
              Status: {meta.label}
            </span>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={() => navigate(BUSINESS_VERIFICATION_PATH)}
        className="w-full py-2.5 rounded-lg bg-gray-900 text-white text-sm font-semibold hover:bg-black transition-colors"
      >
        Go to business verification
      </button>
    </div>
  )
}

/** Shown when the admin has switched the feature off. */
export function TurnedOffCard({ feature = "This feature" }) {
  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-5 flex items-start gap-3">
      <div className="h-10 w-10 shrink-0 rounded-full bg-gray-100 flex items-center justify-center">
        <PowerOff className="w-5 h-5 text-gray-500" />
      </div>
      <div>
        <p className="text-sm font-semibold text-gray-900">Turned off by admin</p>
        <p className="text-xs text-gray-600 mt-1">{feature} is not available right now. Contact support if you need it.</p>
      </div>
    </div>
  )
}

export function ErrorCard({ message, onRetry }) {
  return (
    <div className="rounded-2xl border border-red-200 bg-red-50 p-5 flex items-start gap-3">
      <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
      <div className="flex-1">
        <p className="text-sm font-semibold text-red-800">{message || "Something went wrong"}</p>
        {onRetry ? (
          <button type="button" onClick={onRetry} className="mt-2 text-xs font-semibold text-red-700 underline underline-offset-2">
            Try again
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** Page header in the same style as Bank details / FSSAI pages. */
export function MerchantPageHeader({ title, subtitle, onBack, right }) {
  return (
    <div className="sticky top-0 z-40 border-b border-gray-200 bg-white/95 backdrop-blur shrink-0 print:hidden">
      <div className="px-4 pt-4 pb-3 flex items-center gap-3 md:max-w-3xl md:mx-auto md:px-8 md:py-5 md:w-full">
        {onBack ? (
          <button onClick={onBack} className="p-2 rounded-full hover:bg-gray-100 md:hidden" aria-label="Back">
            <ArrowLeft className="w-5 h-5 text-gray-900" />
          </button>
        ) : null}
        <div className="flex-1 min-w-0">
          <h1 className="text-lg font-bold text-gray-900 md:text-2xl">{title}</h1>
          {subtitle ? <p className="text-xs text-gray-500 md:text-sm">{subtitle}</p> : null}
        </div>
        {right}
      </div>
    </div>
  )
}
