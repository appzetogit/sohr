import { useCallback, useEffect, useRef, useState } from "react"
import {
  Loader2,
  Search,
  ShieldCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  ExternalLink,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  RotateCcw,
} from "lucide-react"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@food/components/ui/dialog"

const debugError = (...args) => {}

const PAGE_SIZE = 20

const STATUS_TABS = [
  { value: "submitted", label: "Submitted" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
  { value: "resubmit", label: "Resubmit" },
  { value: "not_submitted", label: "Not submitted" },
  { value: "all", label: "All" },
]

const STATUS_META = {
  not_submitted: { label: "Not submitted", cls: "bg-slate-100 text-slate-700" },
  submitted: { label: "Awaiting review", cls: "bg-blue-100 text-blue-700" },
  approved: { label: "Approved", cls: "bg-green-100 text-green-700" },
  rejected: { label: "Rejected", cls: "bg-red-100 text-red-700" },
  resubmit: { label: "Resubmit requested", cls: "bg-orange-100 text-orange-700" },
}

const DOC_LABELS = {
  pan: "Owner PAN card",
  aadhaar: "Owner Aadhaar",
  msme: "MSME / Udyam certificate",
  agreement: "Hotel agreement",
}

const PROOF_LABELS = {
  MSME: "MSME / Udyam certificate",
  HOTEL_AGREEMENT: "Hotel agreement",
}

const formatDate = (value, withTime = false) => {
  if (!value) return "—"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString(
    "en-IN",
    withTime
      ? { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }
      : { day: "2-digit", month: "short", year: "numeric" },
  )
}

const maskedAadhaar = (last4) => (last4 ? `XXXX XXXX ${String(last4).slice(-4)}` : "—")

function StatusBadge({ status }) {
  const meta = STATUS_META[status] || STATUS_META.not_submitted
  return <span className={`px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap ${meta.cls}`}>{meta.label}</span>
}

function InfoRow({ label, children }) {
  return (
    <div>
      <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">{label}</p>
      <div className="text-sm text-slate-900 mt-0.5 break-words">{children || "—"}</div>
    </div>
  )
}

function KycDetailDialog({ restaurantId, onClose, onDecided }) {
  const [loading, setLoading] = useState(false)
  const [detail, setDetail] = useState(null)
  const [docs, setDocs] = useState({})
  const [reason, setReason] = useState("")
  const [deciding, setDeciding] = useState("")
  const urlsRef = useRef([])

  const revokeAll = () => {
    urlsRef.current.forEach((u) => URL.revokeObjectURL(u))
    urlsRef.current = []
  }

  useEffect(() => {
    if (!restaurantId) return undefined
    let cancelled = false
    setDetail(null)
    setDocs({})
    setReason("")

    const load = async () => {
      try {
        setLoading(true)
        const res = await adminAPI.getMerchantKyc(restaurantId)
        if (cancelled) return
        const data = res?.data?.data || null
        setDetail(data)
        const present = Object.entries(data?.kyc?.documents || {})
          .filter(([, has]) => has)
          .map(([type]) => type)
        setDocs(Object.fromEntries(present.map((t) => [t, { loading: true }])))
        await Promise.all(
          present.map(async (type) => {
            try {
              const docRes = await adminAPI.getMerchantKycDocument(restaurantId, type)
              const blob = docRes?.data
              if (cancelled || !(blob instanceof Blob)) {
                if (!cancelled) setDocs((prev) => ({ ...prev, [type]: { error: true } }))
                return
              }
              const url = URL.createObjectURL(blob)
              urlsRef.current.push(url)
              setDocs((prev) => ({
                ...prev,
                [type]: { url, isPdf: String(blob.type).includes("pdf"), isImage: String(blob.type).startsWith("image/") },
              }))
            } catch (e) {
              debugError("Error loading KYC document:", type, e)
              if (!cancelled) setDocs((prev) => ({ ...prev, [type]: { error: true } }))
            }
          }),
        )
      } catch (e) {
        debugError("Error fetching KYC detail:", e)
        if (!cancelled) toast.error(e?.response?.data?.message || "Failed to load verification details")
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
      revokeAll()
    }
  }, [restaurantId])

  const decide = async (decision) => {
    const trimmed = reason.trim()
    if (decision !== "approve" && !trimmed) {
      toast.error("Please write a reason so the merchant knows what to fix")
      return
    }
    try {
      setDeciding(decision)
      await adminAPI.decideMerchantKyc(restaurantId, {
        decision,
        reason: decision === "approve" ? trimmed || undefined : trimmed,
      })
      toast.success(
        decision === "approve" ? "Merchant approved" : decision === "reject" ? "Verification rejected" : "Asked merchant to resubmit",
      )
      onDecided()
    } catch (e) {
      debugError("Error deciding KYC:", e)
      toast.error(e?.response?.data?.message || "Failed to save decision")
    } finally {
      setDeciding("")
    }
  }

  const kyc = detail?.kyc || {}
  const missing = Array.isArray(detail?.missing) ? detail.missing : []
  const docTypes = Object.keys(docs)

  return (
    <Dialog open={Boolean(restaurantId)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl p-0 overflow-hidden max-h-[90vh] flex flex-col">
        <DialogHeader className="px-6 py-4 border-b border-slate-200 bg-slate-50">
          <DialogTitle className="text-lg font-semibold text-slate-900 flex items-center gap-3">
            {detail?.restaurantName || "Merchant verification"}
            {detail && <StatusBadge status={kyc.status} />}
          </DialogTitle>
        </DialogHeader>

        <div className="overflow-y-auto p-6 space-y-6">
          {loading && !detail ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="w-6 h-6 animate-spin text-orange-600" />
            </div>
          ) : !detail ? (
            <p className="text-sm text-slate-500 text-center py-10">Could not load details.</p>
          ) : (
            <>
              {missing.length > 0 && (
                <div className="rounded-lg border border-orange-200 bg-orange-50 p-4">
                  <p className="text-sm font-semibold text-orange-800 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4" /> Still missing
                  </p>
                  <ul className="mt-2 list-disc pl-6 text-sm text-orange-800 space-y-0.5">
                    {missing.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </div>
              )}

              {kyc.rejectionReason && (kyc.status === "rejected" || kyc.status === "resubmit") && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                  <span className="font-semibold">Last reason given: </span>
                  {kyc.rejectionReason}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-50 border border-slate-200 rounded-lg p-4">
                <InfoRow label="Restaurant">{detail.restaurantName}</InfoRow>
                <InfoRow label="Restaurant owner (account)">
                  {detail.ownerName}
                  {detail.ownerPhone && <span className="block text-xs text-slate-500">{detail.ownerPhone}</span>}
                </InfoRow>
                <InfoRow label="Owner name (on KYC)">{kyc.ownerName}</InfoRow>
                <InfoRow label="Owner PAN">
                  {kyc.ownerPanNumber && <span className="font-mono">{kyc.ownerPanNumber}</span>}
                </InfoRow>
                <InfoRow label="Owner Aadhaar">
                  {kyc.ownerAadhaarLast4 && <span className="font-mono">{maskedAadhaar(kyc.ownerAadhaarLast4)}</span>}
                </InfoRow>
                <InfoRow label="Business proof">{PROOF_LABELS[kyc.businessProofType]}</InfoRow>
                {kyc.businessProofType === "MSME" && (
                  <InfoRow label="Udyam number">
                    {kyc.msmeUdyamNumber && <span className="font-mono">{kyc.msmeUdyamNumber}</span>}
                  </InfoRow>
                )}
                {kyc.businessProofType === "HOTEL_AGREEMENT" && (
                  <InfoRow label="Agreement valid till">{kyc.agreementValidTill ? formatDate(kyc.agreementValidTill) : ""}</InfoRow>
                )}
                <InfoRow label="Submitted">{kyc.submittedAt ? formatDate(kyc.submittedAt, true) : ""}</InfoRow>
                <InfoRow label="Last reviewed">{kyc.reviewedAt ? formatDate(kyc.reviewedAt, true) : ""}</InfoRow>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-slate-900 mb-3">Documents</h3>
                {docTypes.length === 0 ? (
                  <p className="text-sm text-slate-500">No documents uploaded.</p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {docTypes.map((type) => {
                      const doc = docs[type] || {}
                      return (
                        <div key={type} className="border border-slate-200 rounded-lg overflow-hidden">
                          <div className="flex items-center justify-between px-3 py-2 bg-slate-50 border-b border-slate-200">
                            <span className="text-sm font-medium text-slate-800">{DOC_LABELS[type] || type}</span>
                            {doc.url && (
                              <a
                                href={doc.url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:underline"
                              >
                                Open <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                          <div className="h-48 flex items-center justify-center bg-white">
                            {doc.loading ? (
                              <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
                            ) : doc.error ? (
                              <p className="text-xs text-red-600">Could not load this document</p>
                            ) : doc.isImage ? (
                              <a href={doc.url} target="_blank" rel="noreferrer" className="block w-full h-full">
                                <img src={doc.url} alt={DOC_LABELS[type] || type} className="w-full h-full object-contain" />
                              </a>
                            ) : (
                              <a
                                href={doc.url}
                                target="_blank"
                                rel="noreferrer"
                                className="flex flex-col items-center gap-2 text-sm text-slate-600 hover:text-blue-600"
                              >
                                <FileText className="w-10 h-10" />
                                {doc.isPdf ? "Open PDF" : "Open file"}
                              </a>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-sm font-semibold text-slate-900 mb-1">
                  Reason <span className="font-normal text-slate-500">(required to reject or ask to resubmit)</span>
                </label>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={3}
                  maxLength={500}
                  placeholder="e.g. PAN photo is blurry, please upload a clear copy"
                  className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <p className="text-xs text-slate-500 mt-1">The merchant sees this message.</p>
              </div>
            </>
          )}
        </div>

        {detail && (
          <div className="flex flex-wrap items-center justify-end gap-3 px-6 py-4 border-t border-slate-200 bg-slate-50">
            <button
              type="button"
              onClick={() => decide("resubmit")}
              disabled={Boolean(deciding)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg border border-orange-300 bg-white text-orange-700 hover:bg-orange-50 disabled:opacity-60"
            >
              {deciding === "resubmit" ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
              Ask to resubmit
            </button>
            <button
              type="button"
              onClick={() => decide("reject")}
              disabled={Boolean(deciding)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-60"
            >
              {deciding === "reject" ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
              Reject
            </button>
            <button
              type="button"
              onClick={() => decide("approve")}
              disabled={Boolean(deciding)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:opacity-60"
            >
              {deciding === "approve" ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
              Approve
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export default function MerchantKyc() {
  const [status, setStatus] = useState("submitted")
  const [searchInput, setSearchInput] = useState("")
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [items, setItems] = useState([])
  const [pagination, setPagination] = useState({ page: 1, limit: PAGE_SIZE, total: 0, totalPages: 1 })
  const [loading, setLoading] = useState(false)
  const [openId, setOpenId] = useState(null)

  // Debounce the search box so we do not hit the API on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput.trim())
      setPage(1)
    }, 400)
    return () => clearTimeout(t)
  }, [searchInput])

  const fetchList = useCallback(async () => {
    try {
      setLoading(true)
      const params = { status, page, limit: PAGE_SIZE }
      if (search) params.search = search
      const res = await adminAPI.listMerchantKyc(params)
      const data = res?.data?.data || {}
      setItems(Array.isArray(data.items) ? data.items : [])
      setPagination(data.pagination || { page, limit: PAGE_SIZE, total: 0, totalPages: 1 })
    } catch (e) {
      debugError("Error fetching merchant KYC list:", e)
      toast.error(e?.response?.data?.message || "Failed to load merchant verifications")
    } finally {
      setLoading(false)
    }
  }, [status, page, search])

  useEffect(() => {
    fetchList()
  }, [fetchList])

  const totalPages = Math.max(1, Number(pagination?.totalPages || 1))
  const total = Number(pagination?.total || 0)

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Merchant Verification</h1>
        </div>
        <p className="text-sm text-slate-600">
          Review the KYC documents restaurant owners submit, then approve, reject or ask them to resubmit.
        </p>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 mb-4">
          <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 lg:border-0">
            {STATUS_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                onClick={() => {
                  setStatus(tab.value)
                  setPage(1)
                }}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                  status === tab.value
                    ? "border-orange-600 text-orange-600"
                    : "border-transparent text-slate-600 hover:text-slate-900"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="relative min-w-[240px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search restaurant, owner or phone"
              className="pl-10 pr-4 py-2.5 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
          </div>
        </div>

        <p className="text-sm text-slate-500 mb-3">{total} {total === 1 ? "restaurant" : "restaurants"}</p>

        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-6 h-6 animate-spin text-orange-600" />
          </div>
        ) : items.length === 0 ? (
          <div className="text-center py-16">
            <p className="text-lg font-semibold text-slate-700 mb-1">Nothing here</p>
            <p className="text-sm text-slate-500">
              {search ? "No restaurants match your search." : "No restaurants in this status."}
            </p>
          </div>
        ) : (
          <div className={`overflow-x-auto ${loading ? "opacity-60" : ""}`}>
            <table className="w-full">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  {["Restaurant", "Owner", "City", "Business proof", "Submitted", "KYC status", ""].map((h, i) => (
                    <th key={h || i} className="px-4 py-3 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {items.map((row) => (
                  <tr
                    key={row.restaurantId}
                    onClick={() => setOpenId(row.restaurantId)}
                    className="hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        {row.profileImage ? (
                          <img src={row.profileImage} alt="" className="w-9 h-9 rounded-lg object-cover border border-slate-200" />
                        ) : (
                          <div className="w-9 h-9 rounded-lg bg-slate-100" />
                        )}
                        <div>
                          <p className="text-sm font-medium text-slate-900">{row.restaurantName || "—"}</p>
                          {row.restaurantStatus && <p className="text-xs text-slate-500 capitalize">{row.restaurantStatus}</p>}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <p className="text-sm text-slate-900">{row.ownerName || "—"}</p>
                      {row.ownerPhone && <p className="text-xs text-slate-500">{row.ownerPhone}</p>}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700">{row.city || "—"}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700">
                      {PROOF_LABELS[row.kyc?.businessProofType] || "—"}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700">{formatDate(row.kyc?.submittedAt)}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <StatusBadge status={row.kyc?.status} />
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-right">
                      <span className="text-xs font-semibold text-blue-600">Review</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between mt-4">
            <p className="text-sm text-slate-500">
              Page {page} of {totalPages}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1 || loading}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <ChevronLeft className="w-4 h-4" /> Prev
              </button>
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages || loading}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Next <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      <KycDetailDialog
        restaurantId={openId}
        onClose={() => setOpenId(null)}
        onDecided={() => {
          setOpenId(null)
          fetchList()
        }}
      />
    </div>
  )
}
