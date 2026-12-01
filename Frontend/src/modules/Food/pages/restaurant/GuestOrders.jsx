import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import useRestaurantBackNavigation from "@food/hooks/useRestaurantBackNavigation"
import { ChevronRight, Info, Loader2, Minus, Plus, Search, ShoppingBag } from "lucide-react"
import { restaurantAPI } from "@food/api"
import { toast } from "sonner"
import {
  MerchantPageHeader,
  KycRequiredCard,
  TurnedOffCard,
  ErrorCard,
} from "@food/components/restaurant/MerchantProgramNotice"

const PAYMENT_LABELS = { cash: "Cash", upi: "UPI", room_bill: "Add to room bill" }
const PAGE_SIZE = 20

const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback
const money = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`

/** Flatten the restaurant menu (same shape Inventory uses) into orderable items. */
const flattenMenu = (menu) => {
  const out = []
  const push = (item, category) => {
    const id = String(item?.id || item?._id || "")
    if (!id) return
    if (item.isAvailable === false) return
    if (String(item.approvalStatus || "approved").toLowerCase() === "rejected") return
    out.push({
      id,
      name: item.name || "Item",
      price: Number(item.price) || 0,
      category: category || "Other",
      isVeg: item.foodType === "Veg",
    })
  }
  for (const section of menu?.sections || []) {
    for (const item of section.items || []) push(item, section.name)
    for (const sub of section.subsections || []) {
      for (const item of sub.items || []) push(item, section.name || sub.name)
    }
  }
  return out
}

const STATUS_STYLES = {
  delivered: "bg-green-100 text-green-700",
  confirmed: "bg-blue-100 text-blue-700",
  preparing: "bg-amber-100 text-amber-800",
  ready: "bg-purple-100 text-purple-700",
}
const statusText = (s) => String(s || "").replace(/_/g, " ").toLowerCase()

export default function GuestOrders() {
  const navigate = useNavigate()
  const goBack = useRestaurantBackNavigation()

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [config, setConfig] = useState(null)
  const [kycBlocked, setKycBlocked] = useState(false)

  const [spots, setSpots] = useState([])
  const [menuItems, setMenuItems] = useState([])
  const [menuError, setMenuError] = useState("")

  const [summary, setSummary] = useState(null)
  const [orders, setOrders] = useState([])
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1 })
  const [loadingMore, setLoadingMore] = useState(false)

  const [spotId, setSpotId] = useState("")
  const [guestName, setGuestName] = useState("")
  const [guestPhone, setGuestPhone] = useState("")
  const [paymentMode, setPaymentMode] = useState("")
  const [note, setNote] = useState("")
  const [cart, setCart] = useState({}) // itemId -> quantity
  const [search, setSearch] = useState("")
  const [placing, setPlacing] = useState(false)

  const fetchOrders = useCallback(async (page = 1) => {
    const res = await restaurantAPI.listSelfOrders({ page, limit: PAGE_SIZE })
    const data = res?.data?.data || {}
    setSummary(data.summary || null)
    setOrders((prev) => (page === 1 ? data.orders || [] : [...prev, ...(data.orders || [])]))
    setPagination(data.pagination || { page, totalPages: 1 })
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError("")
    setKycBlocked(false)
    try {
      const res = await restaurantAPI.getSelfOrderConfig()
      const cfg = res?.data?.data || null
      setConfig(cfg)
      if (!cfg?.enabled || !cfg?.kycApproved) return

      const allowed = Array.isArray(cfg.allowedPaymentModes) ? cfg.allowedPaymentModes : []
      setPaymentMode((prev) => (allowed.includes(prev) ? prev : allowed[0] || ""))

      const [spotsRes, menuRes] = await Promise.allSettled([restaurantAPI.listHotelSpots(), restaurantAPI.getMenu()])
      if (spotsRes.status === "fulfilled") {
        setSpots(spotsRes.value?.data?.data?.spots || [])
      } else if (spotsRes.reason?.response?.status === 403) {
        setKycBlocked(true)
      }
      if (menuRes.status === "fulfilled") {
        setMenuItems(flattenMenu(menuRes.value?.data?.data?.menu))
        setMenuError("")
      } else {
        setMenuError(errMsg(menuRes.reason, "Could not load your menu"))
      }
      try {
        await fetchOrders(1)
      } catch (err) {
        if (err?.response?.status === 403) setKycBlocked(true)
        else toast.error(errMsg(err, "Could not load guest orders"))
      }
    } catch (err) {
      setLoadError(errMsg(err, "Could not load guest orders"))
    } finally {
      setLoading(false)
    }
  }, [fetchOrders])

  useEffect(() => {
    load()
  }, [load])

  const activeSpots = useMemo(() => spots.filter((s) => s.isActive !== false), [spots])
  const allowedModes = useMemo(
    () => (Array.isArray(config?.allowedPaymentModes) ? config.allowedPaymentModes.filter((m) => PAYMENT_LABELS[m]) : []),
    [config],
  )
  const itemById = useMemo(() => new Map(menuItems.map((i) => [i.id, i])), [menuItems])
  const cartLines = useMemo(
    () =>
      Object.entries(cart)
        .filter(([id, q]) => q > 0 && itemById.has(id))
        .map(([id, q]) => ({ ...itemById.get(id), quantity: q })),
    [cart, itemById],
  )
  const cartTotal = cartLines.reduce((s, l) => s + l.price * l.quantity, 0)
  const cartCount = cartLines.reduce((s, l) => s + l.quantity, 0)

  const filteredMenu = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = q ? menuItems.filter((i) => i.name.toLowerCase().includes(q) || i.category.toLowerCase().includes(q)) : menuItems
    const groups = new Map()
    for (const item of list) {
      if (!groups.has(item.category)) groups.set(item.category, [])
      groups.get(item.category).push(item)
    }
    return [...groups.entries()]
  }, [menuItems, search])

  const changeQty = (id, delta) => {
    setCart((prev) => {
      const next = Math.max(0, Math.min(99, (prev[id] || 0) + delta))
      const copy = { ...prev }
      if (next === 0) delete copy[id]
      else copy[id] = next
      return copy
    })
  }

  const resetForm = () => {
    setGuestName("")
    setGuestPhone("")
    setNote("")
    setCart({})
    setSearch("")
  }

  const placeOrder = async (e) => {
    e.preventDefault()
    const phone = guestPhone.replace(/\D/g, "")
    if (!spotId) return toast.error("Choose a room or table")
    if (!/^\d{10}$/.test(phone)) return toast.error("Enter the guest's 10-digit mobile number")
    if (!paymentMode) return toast.error("Choose how the guest paid")
    if (cartLines.length === 0) return toast.error("Add at least one item")
    try {
      setPlacing(true)
      await restaurantAPI.createSelfOrder({
        spotId,
        guestName: guestName.trim(),
        guestPhone: phone,
        paymentMode,
        items: cartLines.map((l) => ({ itemId: l.id, quantity: l.quantity })),
        note: note.trim(),
      })
      toast.success("Guest order placed. Find it in your live orders.")
      resetForm()
      await fetchOrders(1).catch(() => {})
    } catch (err) {
      if (err?.response?.status === 403) setKycBlocked(true)
      toast.error(errMsg(err, "Could not place the order"))
    } finally {
      setPlacing(false)
    }
  }

  const loadMore = async () => {
    try {
      setLoadingMore(true)
      await fetchOrders((Number(pagination.page) || 1) + 1)
    } catch (err) {
      toast.error(errMsg(err, "Could not load more"))
    } finally {
      setLoadingMore(false)
    }
  }

  const isPlatformCut = config?.commissionMode !== "merchant_earns"
  const percent = Number(config?.commissionPercent) || 0

  const renderBody = () => {
    if (loading) {
      return (
        <div className="py-12 flex items-center justify-center gap-2 text-gray-600">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Loading...</span>
        </div>
      )
    }
    if (loadError) return <ErrorCard message={loadError} onRetry={load} />
    if (config && config.enabled === false) return <TurnedOffCard feature="Guest ordering" />
    if (kycBlocked || (config && !config.kycApproved)) {
      return <KycRequiredCard feature="guest ordering" status={config?.kycStatus} />
    }

    const inputCls =
      "w-full px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"

    return (
      <div className="space-y-4">
        {/* Summary */}
        <div className="grid grid-cols-3 gap-3">
          <SummaryTile label="Orders" value={summary?.orders ?? 0} />
          <SummaryTile label="Sales" value={money(summary?.sales)} />
          <SummaryTile
            label={isPlatformCut ? "Commission owed to platform" : "Commission you earn"}
            value={money(isPlatformCut ? summary?.commissionOwedToPlatform : summary?.commissionEarned)}
            hint={`${percent}% of item total`}
          />
        </div>

        <div className="rounded-2xl bg-blue-50 border border-blue-100 px-4 py-3 flex items-start gap-2 text-xs text-gray-700">
          <Info className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
          <span>
            Guest orders are created already confirmed and paid (you collect the money). They show up in your normal order
            screen; move them through preparing and ready to delivered there. No delivery partner is assigned, your staff
            takes the food to the room or table.
          </span>
        </div>

        {/* New order */}
        <form onSubmit={placeOrder} className="rounded-2xl border border-gray-200 bg-white p-4 space-y-4 md:p-6">
          <h2 className="text-base font-bold text-gray-900">New guest order</h2>

          {activeSpots.length === 0 ? (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900 flex items-center justify-between gap-2">
              <span>Add a room or table first.</span>
              <button
                type="button"
                onClick={() => navigate("/food/restaurant/hotel-spots")}
                className="font-semibold underline underline-offset-2"
              >
                Hotel rooms & QR
              </button>
            </div>
          ) : null}

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Room / table</label>
              <select value={spotId} onChange={(e) => setSpotId(e.target.value)} className={`${inputCls} bg-white`}>
                <option value="">Choose...</option>
                {activeSpots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Payment</label>
              <div className="flex flex-wrap gap-2">
                {allowedModes.length === 0 ? (
                  <p className="text-xs text-red-600">No payment modes are allowed by admin.</p>
                ) : (
                  allowedModes.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPaymentMode(m)}
                      className={`px-3 py-2 rounded-lg border text-sm font-semibold transition-colors ${
                        paymentMode === m ? "border-gray-900 bg-gray-900 text-white" : "border-gray-300 text-gray-700 hover:bg-gray-50"
                      }`}
                    >
                      {PAYMENT_LABELS[m]}
                    </button>
                  ))
                )}
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Guest name</label>
              <input
                type="text"
                value={guestName}
                maxLength={80}
                onChange={(e) => setGuestName(e.target.value)}
                className={inputCls}
                placeholder="Optional"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Guest mobile number</label>
              <input
                type="tel"
                inputMode="numeric"
                value={guestPhone}
                maxLength={10}
                onChange={(e) => setGuestPhone(e.target.value.replace(/\D/g, "").slice(0, 10))}
                className={inputCls}
                placeholder="10-digit mobile"
              />
            </div>
          </div>

          {/* Items */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-sm font-medium text-gray-700">Items</label>
              {cartCount > 0 ? (
                <button type="button" onClick={() => setCart({})} className="text-xs font-semibold text-gray-500 hover:text-gray-800">
                  Clear
                </button>
              ) : null}
            </div>
            {menuError ? (
              <p className="text-xs text-red-600">{menuError}</p>
            ) : menuItems.length === 0 ? (
              <p className="text-xs text-gray-500">No available items on your menu.</p>
            ) : (
              <div className="rounded-xl border border-gray-200 overflow-hidden">
                <div className="relative border-b border-gray-200">
                  <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search menu"
                    className="w-full pl-9 pr-3 py-2.5 text-sm focus:outline-none"
                  />
                </div>
                <div className="max-h-80 overflow-y-auto divide-y divide-gray-100">
                  {filteredMenu.length === 0 ? (
                    <p className="px-3 py-4 text-xs text-gray-500">No items match.</p>
                  ) : (
                    filteredMenu.map(([category, items]) => (
                      <div key={category}>
                        <p className="px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide text-gray-400 bg-gray-50">{category}</p>
                        {items.map((item) => {
                          const qty = cart[item.id] || 0
                          return (
                            <div key={item.id} className="flex items-center gap-3 px-3 py-2">
                              <span
                                className={`h-3 w-3 shrink-0 border flex items-center justify-center ${item.isVeg ? "border-green-600" : "border-red-600"}`}
                              >
                                <span className={`h-1.5 w-1.5 rounded-full ${item.isVeg ? "bg-green-600" : "bg-red-600"}`} />
                              </span>
                              <div className="flex-1 min-w-0">
                                <p className="text-sm text-gray-900 truncate">{item.name}</p>
                                <p className="text-xs text-gray-500">{money(item.price)}</p>
                              </div>
                              {qty > 0 ? (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => changeQty(item.id, -1)}
                                    className="h-7 w-7 rounded-md border border-gray-300 flex items-center justify-center"
                                    aria-label="Less"
                                  >
                                    <Minus className="w-3.5 h-3.5" />
                                  </button>
                                  <span className="w-5 text-center text-sm font-semibold">{qty}</span>
                                  <button
                                    type="button"
                                    onClick={() => changeQty(item.id, 1)}
                                    className="h-7 w-7 rounded-md border border-gray-300 flex items-center justify-center"
                                    aria-label="More"
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => changeQty(item.id, 1)}
                                  className="px-3 py-1 rounded-md border border-gray-300 text-xs font-semibold text-gray-800 hover:bg-gray-50"
                                >
                                  Add
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {cartLines.length > 0 ? (
            <div className="rounded-xl bg-gray-50 p-3 space-y-1">
              {cartLines.map((l) => (
                <div key={l.id} className="flex justify-between text-sm text-gray-700">
                  <span className="truncate pr-2">
                    {l.quantity} x {l.name}
                  </span>
                  <span>{money(l.price * l.quantity)}</span>
                </div>
              ))}
              <div className="flex justify-between text-sm font-bold text-gray-900 pt-1 border-t border-gray-200">
                <span>Item total</span>
                <span>{money(cartTotal)}</span>
              </div>
              <p className="text-[11px] text-gray-500">Taxes, if any, are added when the order is created.</p>
            </div>
          ) : null}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Note for kitchen</label>
            <textarea
              value={note}
              maxLength={500}
              rows={2}
              onChange={(e) => setNote(e.target.value)}
              className={inputCls}
              placeholder="Optional, e.g. less spicy"
            />
          </div>

          <button
            type="submit"
            disabled={placing || activeSpots.length === 0 || allowedModes.length === 0}
            className="w-full flex items-center justify-center gap-2 py-3.5 rounded-lg text-white text-sm font-bold disabled:opacity-60 disabled:cursor-not-allowed"
            style={{
              background: "linear-gradient(135deg, rgba(var(--module-theme-rgb,37,99,235),0.9), var(--module-theme-color,#2563EB))",
              boxShadow: "0 10px 22px rgba(var(--module-theme-rgb,37,99,235),0.28)",
            }}
          >
            {placing ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShoppingBag className="w-4 h-4" />}
            Place order{cartCount > 0 ? ` · ${money(cartTotal)}` : ""}
          </button>
        </form>

        {/* Past orders */}
        <div className="rounded-2xl border border-gray-200 bg-white">
          <div className="px-4 py-3 border-b border-gray-100">
            <h2 className="text-base font-bold text-gray-900">Past guest orders</h2>
          </div>
          {orders.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-gray-500">No guest orders yet.</p>
          ) : (
            <ul className="divide-y divide-gray-100">
              {orders.map((o) => {
                const mongoId = o.orderMongoId || o._id || o.id
                const displayId = o.orderId || o.order_id || mongoId
                const status = o.orderStatus || o.status
                const created = o.createdAt ? new Date(o.createdAt) : null
                const itemsText = (o.items || []).map((it) => `${it.quantity || 1} x ${it.name}`).join(", ")
                return (
                  <li key={String(mongoId || displayId)}>
                    <button
                      type="button"
                      onClick={() => mongoId && navigate(`/food/restaurant/orders/${mongoId}`)}
                      className="w-full text-left px-4 py-3 flex items-start gap-3 hover:bg-gray-50"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-sm font-semibold text-gray-900">#{displayId}</p>
                          {status ? (
                            <span
                              className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full ${
                                STATUS_STYLES[String(status).toLowerCase()] || "bg-gray-100 text-gray-600"
                              }`}
                            >
                              {statusText(status)}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-xs text-gray-600 mt-0.5">
                          {[o.inHotel?.spotLabel, o.customerName, PAYMENT_LABELS[o.selfOrder?.paymentMode] || o.selfOrder?.paymentMode]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                        {itemsText ? <p className="text-xs text-gray-500 mt-0.5 truncate">{itemsText}</p> : null}
                        {created && !Number.isNaN(created.getTime()) ? (
                          <p className="text-[11px] text-gray-400 mt-0.5">
                            {created.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="text-sm font-bold text-gray-900">{money(o.pricing?.total ?? o.total)}</span>
                        <ChevronRight className="w-4 h-4 text-gray-400" />
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {Number(pagination.page) < Number(pagination.totalPages) ? (
            <div className="p-3 border-t border-gray-100">
              <button
                type="button"
                onClick={loadMore}
                disabled={loadingMore}
                className="w-full py-2.5 rounded-lg border border-gray-300 text-sm font-semibold text-gray-800 hover:bg-gray-50 disabled:opacity-60 flex items-center justify-center gap-2"
              >
                {loadingMore ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                Load more
              </button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-white flex flex-col md:min-h-full md:h-full md:overflow-hidden md:bg-slate-50">
      <MerchantPageHeader title="Guest Orders" subtitle="Orders you take for guests in your hotel" onBack={goBack} />
      <div className="flex-1 overflow-y-auto px-4 pt-4 pb-8 md:min-h-0 md:max-w-3xl md:mx-auto md:px-8 md:py-8 md:w-full">
        {renderBody()}
      </div>
    </div>
  )
}

function SummaryTile({ label, value, hint }) {
  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-3">
      <p className="text-[11px] text-gray-500 leading-tight">{label}</p>
      <p className="text-lg font-bold text-gray-900 mt-1">{value}</p>
      {hint ? <p className="text-[10px] text-gray-400 mt-0.5">{hint}</p> : null}
    </div>
  )
}
