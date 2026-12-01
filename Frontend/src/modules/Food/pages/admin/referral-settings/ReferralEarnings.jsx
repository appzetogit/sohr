import { useCallback, useEffect, useState } from "react"
import { Loader2, TrendingUp, CheckCircle2, RotateCcw, MinusCircle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react"
import { adminAPI } from "@food/api"
import { toast } from "sonner"

const debugError = (...args) => {}

const PAGE_SIZE = 20

const SKIP_REASON_LABELS = {
  self_referral: "Customer referred themselves",
  same_phone: "Referrer and customer share a phone number",
  below_min_order: "Order below minimum order value",
  validity_expired: "Earning period has ended",
  max_orders_reached: "Order limit for this customer reached",
  cap_reached: "Earning cap reached",
  merchant_self_order: "Restaurant owner ordered from own restaurant",
  referrer_inactive: "Referrer account is inactive",
}

const readable = (code) =>
  SKIP_REASON_LABELS[code] ||
  (code ? String(code).replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : "")

const STATUS_STYLES = {
  credited: "bg-green-100 text-green-700",
  reversed: "bg-orange-100 text-orange-700",
  skipped: "bg-slate-100 text-slate-700",
}

const money = (v) => `₹${Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`

const formatDate = (value) => {
  if (!value) return "—"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
}

function SummaryTile({ icon: Icon, label, amount, count, tone }) {
  return (
    <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-5 flex items-center gap-4">
      <div className={`w-11 h-11 rounded-lg flex items-center justify-center ${tone}`}>
        <Icon className="w-5 h-5" />
      </div>
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{label}</p>
        <p className="text-2xl font-bold text-slate-900">{money(amount)}</p>
        <p className="text-xs text-slate-500">{Number(count || 0)} {Number(count) === 1 ? "order" : "orders"}</p>
      </div>
    </div>
  )
}

function PersonCell({ person }) {
  if (!person) return <span className="text-sm text-slate-400">—</span>
  return (
    <div className="leading-5">
      <p className="text-sm font-medium text-slate-900">{person.name || "—"}</p>
      {person.phone && <p className="text-xs text-slate-500">{person.phone}</p>}
    </div>
  )
}

export default function ReferralEarnings() {
  const [loading, setLoading] = useState(false)
  const [items, setItems] = useState([])
  const [summary, setSummary] = useState(null)
  const [pagination, setPagination] = useState({ page: 1, limit: PAGE_SIZE, total: 0, totalPages: 1 })
  const [page, setPage] = useState(1)
  const [status, setStatus] = useState("all")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")

  const fetchEarnings = useCallback(async () => {
    try {
      setLoading(true)
      const params = { page, limit: PAGE_SIZE }
      if (status !== "all") params.status = status
      if (from) params.from = from
      if (to) params.to = to
      const res = await adminAPI.getReferralEarnings(params)
      const data = res?.data?.data || {}
      setItems(Array.isArray(data.items) ? data.items : [])
      setSummary(data.summary || null)
      setPagination(data.pagination || { page, limit: PAGE_SIZE, total: 0, totalPages: 1 })
    } catch (e) {
      debugError("Error fetching referral earnings:", e)
      toast.error(e?.response?.data?.message || "Failed to load referral earnings")
    } finally {
      setLoading(false)
    }
  }, [page, status, from, to])

  useEffect(() => {
    fetchEarnings()
  }, [fetchEarnings])

  const onFilter = (setter) => (e) => {
    setter(e.target.value)
    setPage(1)
  }

  const clearFilters = () => {
    setStatus("all")
    setFrom("")
    setTo("")
    setPage(1)
  }

  const totalPages = Math.max(1, Number(pagination?.totalPages || 1))
  const total = Number(pagination?.total || 0)

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
            <TrendingUp className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Referral Earnings</h1>
        </div>
        <p className="text-sm text-slate-600">
          Commission earned by referrers on orders placed by the customers they invited.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <SummaryTile
          icon={CheckCircle2}
          label="Credited"
          amount={summary?.credited?.amount}
          count={summary?.credited?.count}
          tone="bg-green-100 text-green-700"
        />
        <SummaryTile
          icon={RotateCcw}
          label="Reversed"
          amount={summary?.reversed?.amount}
          count={summary?.reversed?.count}
          tone="bg-orange-100 text-orange-700"
        />
        <SummaryTile
          icon={MinusCircle}
          label="Skipped"
          amount={summary?.skipped?.amount}
          count={summary?.skipped?.count}
          tone="bg-slate-100 text-slate-700"
        />
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
        <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4 mb-4">
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold text-slate-900">Earnings</h2>
            <span className="px-3 py-1 rounded-full text-sm font-semibold bg-slate-100 text-slate-700">{total}</span>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Status</label>
              <select
                value={status}
                onChange={onFilter(setStatus)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
              >
                <option value="all">All</option>
                <option value="credited">Credited</option>
                <option value="reversed">Reversed</option>
                <option value="skipped">Skipped</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">From</label>
              <input
                type="date"
                value={from}
                max={to || undefined}
                onChange={onFilter(setFrom)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">To</label>
              <input
                type="date"
                value={to}
                min={from || undefined}
                onChange={onFilter(setTo)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
            {(status !== "all" || from || to) && (
              <button
                type="button"
                onClick={clearFilters}
                className="px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              >
                Clear
              </button>
            )}
            <button
              type="button"
              onClick={fetchEarnings}
              disabled={loading}
              title="Refresh"
              className="p-2 rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-6 h-6 animate-spin text-orange-600" />
          </div>
        ) : items.length === 0 ? (
          <div className="text-center py-16">
            <p className="text-lg font-semibold text-slate-700 mb-1">No earnings found</p>
            <p className="text-sm text-slate-500">
              {status !== "all" || from || to ? "Try changing the filters." : "Order commissions will appear here."}
            </p>
          </div>
        ) : (
          <div className={`overflow-x-auto ${loading ? "opacity-60" : ""}`}>
            <table className="w-full">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  {["Date", "Order", "Referrer", "Invited customer", "Order amount", "Commission", "Paid by", "Status"].map((h) => (
                    <th key={h} className="px-4 py-3 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {items.map((row) => {
                  const note =
                    row.status === "skipped"
                      ? readable(row.skipReason)
                      : row.status === "reversed"
                        ? readable(row.reverseReason)
                        : ""
                  return (
                    <tr key={row.id} className="hover:bg-slate-50 transition-colors align-top">
                      <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700">{formatDate(row.date)}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="text-sm font-mono font-semibold text-slate-900">
                          {row.orderDisplayId || row.orderId || "—"}
                        </span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap"><PersonCell person={row.referrer} /></td>
                      <td className="px-4 py-3 whitespace-nowrap"><PersonCell person={row.referee} /></td>
                      <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700">{money(row.baseAmount)}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <p className="text-sm font-semibold text-slate-900">{money(row.amount)}</p>
                        {row.percent !== undefined && row.percent !== null && (
                          <p className="text-xs text-slate-500">{Number(row.percent)}%</p>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap text-sm text-slate-700 capitalize">{row.fundedBy || "—"}</td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-1 rounded-full text-xs font-medium capitalize ${STATUS_STYLES[row.status] || "bg-slate-100 text-slate-700"}`}>
                          {row.status || "—"}
                        </span>
                        {note && <p className="text-xs text-slate-500 mt-1 max-w-[220px]">{note}</p>}
                      </td>
                    </tr>
                  )
                })}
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
    </div>
  )
}
