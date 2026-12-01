import { useCallback, useEffect, useMemo, useState } from "react"
import { createPortal } from "react-dom"
import useRestaurantBackNavigation from "@food/hooks/useRestaurantBackNavigation"
import {
  BedDouble,
  Check,
  Loader2,
  Pencil,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react"
import { restaurantAPI } from "@food/api"
import { Switch } from "@food/components/ui/switch"
import { toast } from "sonner"
import SpotQrCode from "@food/components/restaurant/SpotQrCode"
import {
  MerchantPageHeader,
  KycRequiredCard,
  TurnedOffCard,
  ErrorCard,
} from "@food/components/restaurant/MerchantProgramNotice"

const SPOT_TYPES = [
  { value: "room", label: "Room" },
  { value: "table", label: "Table" },
  { value: "lobby", label: "Lobby" },
  { value: "other", label: "Other" },
]
const typeLabel = (t) => SPOT_TYPES.find((x) => x.value === t)?.label || "Other"
const MAX_BULK = 300

const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback

const PRINT_CSS = `
@media print {
  @page { margin: 12mm; }
  html, body { height: auto !important; overflow: visible !important; background: #fff !important; }
  body > *:not(#spot-qr-portal) { display: none !important; }
  #spot-qr-portal, #spot-qr-portal .spot-qr-overlay {
    position: static !important; inset: auto !important; overflow: visible !important;
    background: #fff !important; padding: 0 !important; display: block !important;
  }
  #spot-qr-portal .spot-qr-panel { max-width: none !important; margin: 0 !important; border-radius: 0 !important; }
  #spot-qr-portal .spot-qr-toolbar { display: none !important; }
  #spot-qr-print { padding: 0 !important; }
  #spot-qr-print .spot-qr-card { break-inside: avoid; page-break-inside: avoid; }
}
`

export default function HotelSpots() {
  const goBack = useRestaurantBackNavigation()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [program, setProgram] = useState(null)
  const [kycBlocked, setKycBlocked] = useState(false)
  const [spots, setSpots] = useState([])

  const [mode, setMode] = useState("single") // single | range
  const [spotType, setSpotType] = useState("room")
  const [label, setLabel] = useState("")
  const [prefix, setPrefix] = useState("Room ")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [creating, setCreating] = useState(false)

  const [busyId, setBusyId] = useState("")
  const [editingId, setEditingId] = useState("")
  const [editLabel, setEditLabel] = useState("")
  const [printList, setPrintList] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError("")
    setKycBlocked(false)
    try {
      const res = await restaurantAPI.getMerchantProgram()
      const data = res?.data?.data || null
      setProgram(data)
      const hotelOn = data?.hotel?.enabled !== false
      const kycOk = data?.kyc?.kyc?.status === "approved"
      if (hotelOn && kycOk) {
        try {
          const spotsRes = await restaurantAPI.listHotelSpots()
          setSpots(spotsRes?.data?.data?.spots || [])
        } catch (err) {
          if (err?.response?.status === 403) setKycBlocked(true)
          else throw err
        }
      }
    } catch (err) {
      setLoadError(errMsg(err, "Could not load rooms and tables"))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const hotelEnabled = program ? program.hotel?.enabled !== false : true
  const kycStatus = program?.kyc?.kyc?.status
  const needsKyc = kycBlocked || (program && kycStatus !== "approved")
  const activeSpots = useMemo(() => spots.filter((s) => s.isActive !== false), [spots])

  const rangeCount = useMemo(() => {
    const a = parseInt(from, 10)
    const b = parseInt(to, 10)
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0
    return b - a + 1
  }, [from, to])

  const handle403 = (err) => {
    if (err?.response?.status === 403) {
      setKycBlocked(true)
      return true
    }
    return false
  }

  const handleCreate = async (e) => {
    e.preventDefault()
    let body
    if (mode === "single") {
      const l = label.trim()
      if (!l) {
        toast.error("Enter a name, e.g. Room 101")
        return
      }
      body = { label: l, type: spotType }
    } else {
      const a = parseInt(from, 10)
      const b = parseInt(to, 10)
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < a) {
        toast.error("Enter a valid number range, e.g. 101 to 120")
        return
      }
      if (b - a + 1 > MAX_BULK) {
        toast.error(`You can add at most ${MAX_BULK} at a time`)
        return
      }
      body = { prefix, from: a, to: b, type: spotType }
    }
    try {
      setCreating(true)
      const res = await restaurantAPI.createHotelSpots(body)
      const data = res?.data?.data || {}
      if (Array.isArray(data.spots)) setSpots(data.spots)
      const created = Number(data.created) || 0
      const skipped = Number(data.skipped) || 0
      toast.success(
        skipped
          ? `Added ${created}. Skipped ${skipped} that already exist.`
          : `Added ${created || 1} ${created === 1 || mode === "single" ? "spot" : "spots"}`,
      )
      setLabel("")
      setFrom("")
      setTo("")
    } catch (err) {
      if (!handle403(err)) toast.error(errMsg(err, "Could not add"))
    } finally {
      setCreating(false)
    }
  }

  const runSpotAction = async (id, fn, successMsg) => {
    try {
      setBusyId(id)
      const res = await fn()
      const list = res?.data?.data?.spots
      if (Array.isArray(list)) setSpots(list)
      if (successMsg) toast.success(successMsg)
      return true
    } catch (err) {
      if (!handle403(err)) toast.error(errMsg(err, "Something went wrong"))
      return false
    } finally {
      setBusyId("")
    }
  }

  const toggleActive = (spot, value) =>
    runSpotAction(spot.id, () => restaurantAPI.updateHotelSpot(spot.id, { isActive: value }), value ? "Turned on" : "Turned off")

  const saveRename = async (spot) => {
    const l = editLabel.trim()
    if (!l) {
      toast.error("Name cannot be empty")
      return
    }
    if (l === spot.label) {
      setEditingId("")
      return
    }
    const ok = await runSpotAction(spot.id, () => restaurantAPI.updateHotelSpot(spot.id, { label: l }), "Renamed")
    if (ok) setEditingId("")
  }

  const rotateQr = (spot) => {
    const yes = window.confirm(
      `Create a new QR for "${spot.label}"?\n\nThe old printed QR for this spot will stop working. You will need to print and stick the new one.`,
    )
    if (!yes) return
    runSpotAction(spot.id, () => restaurantAPI.rotateHotelSpotQr(spot.id), "New QR created. Print it again.")
  }

  const removeSpot = (spot) => {
    const yes = window.confirm(`Delete "${spot.label}"? Its QR code will stop working.`)
    if (!yes) return
    runSpotAction(spot.id, () => restaurantAPI.deleteHotelSpot(spot.id), "Deleted")
  }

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
    if (!hotelEnabled) return <TurnedOffCard feature="Hotel rooms & tables" />
    if (needsKyc) return <KycRequiredCard feature="hotel rooms & QR codes" status={kycStatus} />

    return (
      <div className="space-y-4">
        <div className="rounded-2xl bg-blue-50 border border-blue-100 px-4 py-3 text-xs text-gray-700">
          Add each room or table, then print its QR and stick it there. Guests who scan it can order from your menu
          to that room or table. Turn a spot off to stop orders from it without deleting it.
        </div>

        {/* Add form */}
        <form onSubmit={handleCreate} className="rounded-2xl border border-gray-200 bg-white p-4 space-y-4 md:p-6">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h2 className="text-base font-bold text-gray-900">Add rooms or tables</h2>
            <div className="inline-flex rounded-lg bg-gray-100 p-1 text-xs font-semibold">
              {[
                { v: "single", l: "One" },
                { v: "range", l: "Numbered range" },
              ].map((o) => (
                <button
                  key={o.v}
                  type="button"
                  onClick={() => setMode(o.v)}
                  className={`px-3 py-1.5 rounded-md transition-colors ${mode === o.v ? "bg-white shadow text-gray-900" : "text-gray-600"}`}
                >
                  {o.l}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Type</label>
            <div className="flex flex-wrap gap-2">
              {SPOT_TYPES.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  onClick={() => setSpotType(t.value)}
                  className={`px-3 py-1.5 rounded-full border text-xs font-semibold transition-colors ${
                    spotType === t.value ? "border-gray-900 bg-gray-900 text-white" : "border-gray-300 text-gray-700 hover:bg-gray-50"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {mode === "single" ? (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Name</label>
              <input
                type="text"
                value={label}
                maxLength={60}
                onChange={(e) => setLabel(e.target.value)}
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"
                placeholder="e.g. Room 101 or Table 4"
              />
            </div>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Prefix</label>
                  <input
                    type="text"
                    value={prefix}
                    maxLength={40}
                    onChange={(e) => setPrefix(e.target.value)}
                    className="w-full px-3 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"
                    placeholder="Room "
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">From</label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={from}
                    onChange={(e) => setFrom(e.target.value)}
                    className="w-full px-3 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"
                    placeholder="101"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">To</label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                    className="w-full px-3 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"
                    placeholder="120"
                  />
                </div>
              </div>
              <p className={`text-xs ${rangeCount > MAX_BULK ? "text-red-600" : "text-gray-500"}`}>
                {rangeCount > 0
                  ? `Creates ${rangeCount}: "${prefix}${from}" to "${prefix}${to}".${rangeCount > MAX_BULK ? ` Maximum ${MAX_BULK} at a time.` : ""}`
                  : `Up to ${MAX_BULK} at a time. Existing names are skipped.`}
              </p>
            </div>
          )}

          <button
            type="submit"
            disabled={creating}
            className="w-full flex items-center justify-center gap-2 py-3 rounded-lg text-white text-sm font-bold disabled:opacity-60"
            style={{
              background: "linear-gradient(135deg, rgba(var(--module-theme-rgb,37,99,235),0.9), var(--module-theme-color,#2563EB))",
            }}
          >
            {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            {mode === "single" ? "Add" : "Add range"}
          </button>
        </form>

        {/* List */}
        <div className="rounded-2xl border border-gray-200 bg-white md:p-2">
          <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-100">
            <div>
              <h2 className="text-base font-bold text-gray-900">Your rooms & tables</h2>
              <p className="text-xs text-gray-500">
                {spots.length} total · {activeSpots.length} active
              </p>
            </div>
            <button
              type="button"
              disabled={activeSpots.length === 0}
              onClick={() => setPrintList(activeSpots)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-gray-900 text-white text-xs font-semibold hover:bg-black disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Printer className="w-4 h-4" /> Print QR
            </button>
          </div>

          {spots.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-gray-500">
              <BedDouble className="w-8 h-8 mx-auto text-gray-300 mb-2" />
              No rooms or tables yet. Add them above.
            </div>
          ) : (
            <ul className="divide-y divide-gray-100">
              {spots.map((spot) => {
                const busy = busyId === spot.id
                const isEditing = editingId === spot.id
                return (
                  <li key={spot.id} className="px-4 py-3 flex flex-wrap items-center gap-3">
                    <div className="flex-1 min-w-[10rem]">
                      {isEditing ? (
                        <div className="flex items-center gap-2">
                          <input
                            autoFocus
                            value={editLabel}
                            maxLength={60}
                            onChange={(e) => setEditLabel(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") saveRename(spot)
                              if (e.key === "Escape") setEditingId("")
                            }}
                            className="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                          <button type="button" disabled={busy} onClick={() => saveRename(spot)} className="p-2 rounded-lg bg-gray-900 text-white" aria-label="Save name">
                            <Check className="w-4 h-4" />
                          </button>
                          <button type="button" onClick={() => setEditingId("")} className="p-2 rounded-lg border border-gray-300" aria-label="Cancel">
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <p className={`text-sm font-semibold ${spot.isActive === false ? "text-gray-400" : "text-gray-900"}`}>{spot.label}</p>
                          <span className="text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
                            {typeLabel(spot.type)}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(spot.id)
                              setEditLabel(spot.label || "")
                            }}
                            className="p-1 rounded hover:bg-gray-100"
                            aria-label="Rename"
                          >
                            <Pencil className="w-3.5 h-3.5 text-gray-500" />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {busy ? <Loader2 className="w-4 h-4 animate-spin text-gray-400" /> : null}
                      <label className="flex items-center gap-2 text-xs text-gray-600">
                        <Switch
                          checked={spot.isActive !== false}
                          disabled={busy}
                          onCheckedChange={(v) => toggleActive(spot, v)}
                          className="data-[state=checked]:bg-green-600 data-[state=unchecked]:bg-gray-300"
                        />
                        {spot.isActive !== false ? "Active" : "Off"}
                      </label>
                      <button
                        type="button"
                        disabled={busy || !spot.qrUrl}
                        onClick={() => setPrintList([spot])}
                        className="p-2 rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50"
                        title="Show / print QR"
                        aria-label="Show QR"
                      >
                        <QrCode className="w-4 h-4 text-gray-700" />
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => rotateQr(spot)}
                        className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg border border-gray-300 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                        title="Replace QR (old printed QR stops working)"
                      >
                        <RefreshCw className="w-3.5 h-3.5" /> New QR
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => removeSpot(spot)}
                        className="p-2 rounded-lg border border-red-200 text-red-600 hover:bg-red-50 disabled:opacity-50"
                        aria-label="Delete"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-white flex flex-col md:min-h-full md:h-full md:overflow-hidden md:bg-slate-50">
      <MerchantPageHeader title="Hotel Rooms & QR" subtitle="Rooms and tables guests can order from" onBack={goBack} />
      <div className="flex-1 overflow-y-auto px-4 pt-4 pb-8 md:min-h-0 md:max-w-3xl md:mx-auto md:px-8 md:py-8 md:w-full">
        {renderBody()}
      </div>

      {printList ? <QrPrintSheet spots={printList} onClose={() => setPrintList(null)} /> : null}
    </div>
  )
}

function QrPrintSheet({ spots, onClose }) {
  // Portal straight into <body> so the print stylesheet can hide the rest of the app.
  return createPortal(
    <div id="spot-qr-portal" className="spot-qr-overlay fixed inset-0 z-[100] bg-black/60 flex items-start justify-center p-4 overflow-y-auto">
      <style>{PRINT_CSS}</style>
      <div className="spot-qr-panel bg-white rounded-2xl w-full max-w-4xl my-4">
        <div className="spot-qr-toolbar flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-200">
          <div>
            <p className="text-sm font-semibold text-gray-900">Print QR codes</p>
            <p className="text-xs text-gray-500">
              {spots.length} {spots.length === 1 ? "code" : "codes"} · Cut along the borders and stick each at its room or table.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-gray-900 text-white text-xs font-semibold hover:bg-black"
            >
              <Printer className="w-4 h-4" /> Print
            </button>
            <button type="button" onClick={onClose} className="p-2 rounded-full hover:bg-gray-100" aria-label="Close">
              <X className="w-5 h-5 text-gray-700" />
            </button>
          </div>
        </div>
        <div id="spot-qr-print" className="p-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 print:grid-cols-3">
            {spots.map((spot) => (
              <div key={spot.id} className="spot-qr-card border border-dashed border-gray-400 rounded-lg p-3 flex flex-col items-center text-center">
                <SpotQrCode value={spot.qrUrl} size={240} />
                <p className="mt-2 text-base font-bold text-gray-900 break-words">{spot.label}</p>
                <p className="text-[11px] text-gray-500">Scan to order</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
