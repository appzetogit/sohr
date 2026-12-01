import { useCallback, useEffect, useMemo, useState } from "react"
import { CheckCircle2, Loader2, RefreshCw, Search } from "lucide-react"
import { restaurantAPI } from "@food/api"
import { toast } from "sonner"

/**
 * Counter for orders placed INSIDE the restaurant (self service / table):
 * hand food over, take payment by cash / UPI / card, complete the order.
 * Completing sends status "delivered"; the server marks a pay-later order paid.
 */

const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback
const money = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`
const REFRESH_MS = 10000

const isInRestaurant = (o) => o?.serviceType === "self_service" || o?.serviceType === "dine_in"
const rawStatus = (o) => String(o?.orderStatus || "").toLowerCase()
const isPaid = (o) => String(o?.payment?.status || "").toLowerCase() === "paid"

/** Which counter column an order belongs in, or null. Exported for the test. */
export function counterSection(o) {
  if (!isInRestaurant(o)) return null
  const s = rawStatus(o)
  if (s === "delivered") return "done"
  if (s === "picked_up" || (o.serviceType === "dine_in" && s === "ready_for_pickup")) return "payment"
  if (s === "ready_for_pickup") return "ready"
  return null
}

const orderNumber = (o) => `#${o.displayNumber || o.order_id || String(o._id || "").slice(-6)}`

function OrderCard({ order, busy, onHandOver, onComplete }) {
  const section = counterSection(order)
  const where = order.serviceType === "dine_in" ? `Table ${order.tableLabel || "-"}` : "Self service"
  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-2xl font-extrabold text-gray-900">{orderNumber(order)}</p>
          <p className="text-xs font-semibold text-amber-700">{where}</p>
          {order.customerName ? <p className="text-xs text-gray-500">{order.customerName}</p> : null}
        </div>
        <div className="text-right">
          <p className="text-lg font-bold text-gray-900">{money(order.pricing?.total ?? order.total)}</p>
          <span
            className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold ${
              isPaid(order) ? "bg-green-50 text-green-700" : "bg-red-50 text-red-600"
            }`}
          >
            {isPaid(order) ? `Paid (${order.payment?.method || ""})` : "Not paid"}
          </span>
        </div>
      </div>

      <ul className="text-sm text-gray-700 space-y-0.5">
        {(order.items || []).map((it, i) => (
          <li key={i}>
            {it.quantity} × {it.name}
            {it.variantName ? ` (${it.variantName})` : ""}
          </li>
        ))}
      </ul>
      {order.complimentaryItem ? (
        <p className="rounded-lg bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800">🎁 Add: {order.complimentaryItem}</p>
      ) : null}

      {section === "ready" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => onHandOver(order)}
          className="w-full rounded-xl border border-gray-300 py-2.5 text-sm font-semibold text-gray-800 disabled:opacity-50"
        >
          Handed over (customer could not slide)
        </button>
      ) : null}
      {section === "payment" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => onComplete(order)}
          className="w-full rounded-xl bg-amber-600 py-3 text-sm font-bold text-white disabled:opacity-50"
        >
          {busy ? (
            <Loader2 className="mx-auto h-5 w-5 animate-spin" />
          ) : isPaid(order) ? (
            "Paid in app – complete"
          ) : (
            `Paid ${money(order.pricing?.total ?? order.total)} by cash / UPI / card – complete`
          )}
        </button>
      ) : null}
    </div>
  )
}

export default function Counter() {
  const [orders, setOrders] = useState([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState("")
  const [query, setQuery] = useState("")

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const res = await restaurantAPI.getOrders({
        orderStatus: "ready_for_pickup,picked_up,delivered",
        limit: 100,
      })
      const rows = res?.data?.data?.orders || []
      // "Done" only for today (local time); open orders whatever their date.
      const today = new Date().toDateString()
      setOrders(
        rows.filter(
          (o) =>
            isInRestaurant(o) &&
            (rawStatus(o) !== "delivered" || new Date(o.updatedAt || o.createdAt).toDateString() === today),
        ),
      )
    } catch (err) {
      if (!quiet) toast.error(errMsg(err, "Could not load counter orders"))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(() => load(true), REFRESH_MS)
    return () => clearInterval(t)
  }, [load])

  const run = async (order, status, success) => {
    const id = String(order._id || order.orderMongoId)
    setBusyId(id)
    try {
      await restaurantAPI.updateOrderStatus(id, { orderStatus: status })
      toast.success(success)
      await load(true)
    } catch (err) {
      toast.error(errMsg(err, "Could not update the order"))
    } finally {
      setBusyId("")
    }
  }

  const onComplete = (order) => {
    const amount = money(order.pricing?.total ?? order.total)
    const ok = window.confirm(
      isPaid(order)
        ? `Complete order ${orderNumber(order)}? It is already paid in the app.`
        : `Received ${amount} for order ${orderNumber(order)}?\n\nThe order will be marked paid and completed.`,
    )
    if (ok) run(order, "delivered", `Order ${orderNumber(order)} completed`)
  }

  const onHandOver = (order) => {
    if (window.confirm(`Hand over order ${orderNumber(order)} to the customer?`)) {
      run(order, "picked_up", `Order ${orderNumber(order)} handed over`)
    }
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^#/, "")
    if (!q) return orders
    return orders.filter((o) =>
      [o.displayNumber, String(Number(o.displayNumber) || ""), o.order_id, o.tableLabel, o.customerName]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q)),
    )
  }, [orders, query])

  const columns = [
    { key: "payment", title: "Waiting for payment", hint: "Collected or served. Take the money, then complete." },
    { key: "ready", title: "Ready – waiting for customer", hint: "Customer will slide to collect in their app." },
    { key: "done", title: "Done today", hint: "Paid and completed." },
  ]

  return (
    <div className="min-h-screen bg-gray-50 p-4 md:p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Counter</h1>
          <p className="text-sm text-gray-500">Self service and table orders. Updates every 10 seconds.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2">
            <Search className="h-4 w-4 text-gray-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Order no. or table"
              className="w-40 text-sm outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => load()}
            className="rounded-xl border border-gray-200 bg-white p-2.5"
            aria-label="Refresh"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {columns.map((col) => {
          const list = visible.filter((o) => counterSection(o) === col.key)
          return (
            <section key={col.key} className="space-y-3">
              <div>
                <h2 className="text-sm font-bold text-gray-900">
                  {col.title} <span className="text-gray-400">({list.length})</span>
                </h2>
                <p className="text-xs text-gray-500">{col.hint}</p>
              </div>
              {list.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-gray-200 p-6 text-center text-sm text-gray-400">
                  {col.key === "done" ? <CheckCircle2 className="mx-auto mb-1 h-5 w-5" /> : null}
                  Nothing here
                </div>
              ) : (
                list.map((o) => (
                  <OrderCard
                    key={String(o._id)}
                    order={o}
                    busy={busyId === String(o._id)}
                    onComplete={onComplete}
                    onHandOver={onHandOver}
                  />
                ))
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}
