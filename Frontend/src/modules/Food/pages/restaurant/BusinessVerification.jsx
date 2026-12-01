import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import useRestaurantBackNavigation from "@food/hooks/useRestaurantBackNavigation"
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Clock,
  Eye,
  FileText,
  Loader2,
  Lock,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react"
import { restaurantAPI } from "@food/api"
import { toast } from "sonner"
import { MerchantPageHeader, ErrorCard, getKycStatusMeta } from "@food/components/restaurant/MerchantProgramNotice"

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/
const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/
const MAX_FILE_BYTES = 10 * 1024 * 1024
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"]
const FILE_ACCEPT = ".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"

const PROOF_LABELS = {
  MSME: { title: "MSME / Udyam registration", hint: "Udyam number and certificate" },
  HOTEL_AGREEMENT: { title: "Hotel agreement", hint: "Agreement with the hotel and its valid-till date" },
}

const EMPTY_FORM = {
  ownerName: "",
  ownerPanNumber: "",
  ownerAadhaarLast4: "",
  businessProofType: "",
  msmeUdyamNumber: "",
  agreementValidTill: "",
}

const toDateInput = (value) => {
  if (!value) return ""
  const s = String(value)
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return ""
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

const formFromKyc = (kyc) => ({
  ownerName: kyc?.ownerName || "",
  ownerPanNumber: kyc?.ownerPanNumber || "",
  ownerAadhaarLast4: kyc?.ownerAadhaarLast4 || "",
  businessProofType: kyc?.businessProofType || "",
  msmeUdyamNumber: kyc?.msmeUdyamNumber || "",
  agreementValidTill: toDateInput(kyc?.agreementValidTill),
})

const formatDateTime = (value) => {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
}

const errMsg = (err, fallback) => err?.response?.data?.message || err?.message || fallback

export default function BusinessVerification() {
  const goBack = useRestaurantBackNavigation()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [kyc, setKyc] = useState(null)
  const [requirements, setRequirements] = useState(null)
  const [missing, setMissing] = useState([])
  const [form, setForm] = useState(EMPTY_FORM)
  const [savedForm, setSavedForm] = useState(EMPTY_FORM)
  const [errors, setErrors] = useState({})
  const [saving, setSaving] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [uploading, setUploading] = useState("")
  const [preview, setPreview] = useState(null) // { url, type, title }

  const applyPayload = useCallback((payload) => {
    if (!payload) return
    setKyc(payload.kyc || null)
    if (payload.requirements) setRequirements(payload.requirements)
    setMissing(Array.isArray(payload.missing) ? payload.missing : [])
    const next = formFromKyc(payload.kyc)
    setForm(next)
    setSavedForm(next)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError("")
    try {
      const res = await restaurantAPI.getMyKyc()
      applyPayload(res?.data?.data)
    } catch (err) {
      setLoadError(errMsg(err, "Could not load business verification"))
    } finally {
      setLoading(false)
    }
  }, [applyPayload])

  useEffect(() => {
    load()
  }, [load])

  // Revoke any object URL when the preview closes or the page unmounts.
  useEffect(() => {
    if (!preview?.url) return undefined
    const url = preview.url
    return () => URL.revokeObjectURL(url)
  }, [preview])

  const status = kyc?.status || "not_submitted"
  const isLocked = status === "approved"
  const docs = kyc?.documents || {}
  const req = requirements || {}
  const allowedProofs = useMemo(
    () => (Array.isArray(req.allowedBusinessProofs) ? req.allowedBusinessProofs.filter((p) => PROOF_LABELS[p]) : []),
    [req.allowedBusinessProofs],
  )
  const isDirty = useMemo(
    () => Object.keys(EMPTY_FORM).some((k) => String(form[k] || "") !== String(savedForm[k] || "")),
    [form, savedForm],
  )

  const setField = (field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }))
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: null }))
  }

  const validate = () => {
    const e = {}
    const pan = form.ownerPanNumber.trim()
    if (pan && !PAN_REGEX.test(pan)) e.ownerPanNumber = "Enter a valid PAN, e.g. ABCDE1234F"
    const last4 = form.ownerAadhaarLast4.trim()
    if (last4 && !/^\d{4}$/.test(last4)) e.ownerAadhaarLast4 = "Enter exactly the last 4 digits"
    const udyam = form.msmeUdyamNumber.trim()
    if (form.businessProofType === "MSME" && udyam && !UDYAM_REGEX.test(udyam)) {
      e.msmeUdyamNumber = "Enter a valid Udyam number, e.g. UDYAM-MH-01-0001234"
    }
    setErrors(e)
    return Object.keys(e).length === 0
  }

  const buildPayload = () => {
    const payload = { ownerName: form.ownerName.trim() }
    if (req.requireOwnerPan) payload.ownerPanNumber = form.ownerPanNumber.trim().toUpperCase()
    if (req.requireOwnerAadhaar) payload.ownerAadhaarLast4 = form.ownerAadhaarLast4.trim()
    if (req.requireBusinessProof) {
      payload.businessProofType = form.businessProofType
      if (form.businessProofType === "MSME") payload.msmeUdyamNumber = form.msmeUdyamNumber.trim().toUpperCase()
      if (form.businessProofType === "HOTEL_AGREEMENT") payload.agreementValidTill = form.agreementValidTill || ""
    }
    return payload
  }

  const saveDraft = async ({ quiet = false } = {}) => {
    if (!validate()) {
      toast.error("Please fix the highlighted fields")
      return false
    }
    try {
      setSaving(true)
      const res = await restaurantAPI.saveMyKyc(buildPayload())
      applyPayload(res?.data?.data)
      if (!quiet) toast.success("Details saved")
      return true
    } catch (err) {
      toast.error(errMsg(err, "Could not save details"))
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = async () => {
    if (isDirty) {
      const ok = await saveDraft({ quiet: true })
      if (!ok) return
    }
    try {
      setSubmitting(true)
      const res = await restaurantAPI.submitMyKyc()
      applyPayload(res?.data?.data)
      toast.success("Submitted for review")
    } catch (err) {
      toast.error(errMsg(err, "Could not submit for review"))
    } finally {
      setSubmitting(false)
    }
  }

  const handleUpload = async (docType, file) => {
    if (!file) return
    if (!ALLOWED_TYPES.includes(file.type)) {
      toast.error("Upload a JPG, PNG, WEBP or PDF file")
      return
    }
    if (file.size > MAX_FILE_BYTES) {
      toast.error("File is too large. Maximum size is 10 MB")
      return
    }
    try {
      setUploading(docType)
      const res = await restaurantAPI.uploadMyKycDocument(docType, file)
      const payload = res?.data?.data
      if (payload) {
        // Keep unsaved typing; only refresh status, documents and checklist.
        setKyc(payload.kyc || null)
        if (payload.requirements) setRequirements(payload.requirements)
        setMissing(Array.isArray(payload.missing) ? payload.missing : [])
      }
      toast.success("Document uploaded")
    } catch (err) {
      toast.error(errMsg(err, "Upload failed"))
    } finally {
      setUploading("")
    }
  }

  const handleView = async (docType, title) => {
    try {
      const res = await restaurantAPI.getMyKycDocument(docType)
      const blob = res?.data
      if (!(blob instanceof Blob) || blob.size === 0) throw new Error("Document not found")
      const url = URL.createObjectURL(blob)
      setPreview({ url, type: blob.type || "", title })
    } catch (err) {
      toast.error(errMsg(err, "Could not open document"))
    }
  }

  const inputClass = (key) =>
    `w-full px-4 py-3 border rounded-lg focus:outline-none focus:ring-2 text-base transition-colors disabled:bg-gray-50 disabled:text-gray-600 ${
      errors[key]
        ? "border-red-500 focus:ring-red-500 focus:border-red-500"
        : "border-gray-300 focus:ring-blue-500 focus:border-transparent"
    }`

  const FieldError = ({ field }) =>
    errors[field] ? (
      <p className="mt-1.5 text-xs text-red-600 flex items-center gap-1">
        <AlertCircle className="w-3 h-3" /> {errors[field]}
      </p>
    ) : null

  const busy = saving || submitting || Boolean(uploading)
  const meta = getKycStatusMeta(status)

  return (
    <div className="min-h-screen bg-white flex flex-col md:min-h-full md:h-full md:overflow-hidden md:bg-slate-50">
      <MerchantPageHeader
        title="Business Verification"
        subtitle="Verify your business to unlock hotel features"
        onBack={goBack}
        right={
          kyc ? (
            <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ${meta.cls}`}>{meta.label}</span>
          ) : null
        }
      />

      <div className="flex-1 overflow-y-auto px-4 pt-4 pb-8 md:min-h-0 md:max-w-3xl md:mx-auto md:px-8 md:py-8 md:w-full">
        {loading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-gray-600">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading details...</span>
          </div>
        ) : loadError ? (
          <ErrorCard message={loadError} onRetry={load} />
        ) : (
          <div className="space-y-4">
            <StatusBanner status={status} kyc={kyc} />

            {!isLocked && missing.length > 0 ? (
              <div className="rounded-2xl border border-gray-200 bg-white p-4">
                <p className="text-sm font-semibold text-gray-900 mb-2">Still needed before you can submit</p>
                <ul className="space-y-1.5">
                  {missing.map((m) => (
                    <li key={m} className="flex items-start gap-2 text-sm text-gray-700">
                      <Circle className="w-4 h-4 text-gray-400 shrink-0 mt-0.5" />
                      <span>{m}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {!isLocked && missing.length === 0 && status !== "submitted" ? (
              <div className="rounded-2xl border border-green-200 bg-green-50 p-4 flex items-start gap-2 text-sm text-green-800">
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                <span>Everything required is filled in. Save and submit for review.</span>
              </div>
            ) : null}

            {/* Step 1: owner */}
            <Section step={1} title="Owner details">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Owner name (as on PAN)</label>
                <input
                  type="text"
                  value={form.ownerName}
                  disabled={isLocked}
                  onChange={(e) => setField("ownerName", e.target.value)}
                  className={inputClass("ownerName")}
                  placeholder="Full name of the owner"
                  maxLength={120}
                />
              </div>
            </Section>

            {/* Step 2: PAN */}
            {req.requireOwnerPan ? (
              <Section step={2} title="Owner PAN">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">PAN number</label>
                  <input
                    type="text"
                    value={form.ownerPanNumber}
                    disabled={isLocked}
                    maxLength={10}
                    onChange={(e) => setField("ownerPanNumber", e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
                    className={`${inputClass("ownerPanNumber")} font-mono tracking-widest`}
                    placeholder="ABCDE1234F"
                  />
                  <FieldError field="ownerPanNumber" />
                </div>
                <DocumentRow
                  docType="pan"
                  title="PAN card photo"
                  uploaded={docs.pan}
                  locked={isLocked}
                  uploading={uploading === "pan"}
                  disabled={busy}
                  onUpload={handleUpload}
                  onView={handleView}
                />
              </Section>
            ) : null}

            {/* Step 3: Aadhaar */}
            {req.requireOwnerAadhaar ? (
              <Section step={req.requireOwnerPan ? 3 : 2} title="Owner Aadhaar">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Last 4 digits of Aadhaar</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={form.ownerAadhaarLast4}
                    disabled={isLocked}
                    maxLength={4}
                    onChange={(e) => setField("ownerAadhaarLast4", e.target.value.replace(/\D/g, "").slice(0, 4))}
                    className={`${inputClass("ownerAadhaarLast4")} font-mono tracking-[0.4em] max-w-[10rem]`}
                    placeholder="1234"
                  />
                  <p className="mt-1.5 text-xs text-gray-500">Only the last 4 digits. Never enter the full Aadhaar number.</p>
                  <FieldError field="ownerAadhaarLast4" />
                </div>
                <DocumentRow
                  docType="aadhaar"
                  title="Masked Aadhaar"
                  help="Upload Aadhaar with the first 8 digits hidden (masked Aadhaar from UIDAI / DigiLocker). Do not upload an unmasked Aadhaar."
                  uploaded={docs.aadhaar}
                  locked={isLocked}
                  uploading={uploading === "aadhaar"}
                  disabled={busy}
                  onUpload={handleUpload}
                  onView={handleView}
                />
              </Section>
            ) : null}

            {/* Step 4: business proof */}
            {req.requireBusinessProof && allowedProofs.length > 0 ? (
              <Section
                step={1 + (req.requireOwnerPan ? 1 : 0) + (req.requireOwnerAadhaar ? 1 : 0) + 1}
                title="Business proof"
              >
                <div className="grid gap-2 sm:grid-cols-2">
                  {allowedProofs.map((p) => {
                    const active = form.businessProofType === p
                    return (
                      <button
                        key={p}
                        type="button"
                        disabled={isLocked}
                        onClick={() => setField("businessProofType", p)}
                        className={`text-left rounded-xl border p-3 transition-colors disabled:cursor-not-allowed ${
                          active ? "border-gray-900 bg-gray-900 text-white" : "border-gray-200 bg-white hover:bg-gray-50 text-gray-900"
                        }`}
                      >
                        <p className="text-sm font-semibold">{PROOF_LABELS[p].title}</p>
                        <p className={`text-xs mt-0.5 ${active ? "text-gray-200" : "text-gray-500"}`}>{PROOF_LABELS[p].hint}</p>
                      </button>
                    )
                  })}
                </div>

                {form.businessProofType === "MSME" ? (
                  <>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">Udyam registration number</label>
                      <input
                        type="text"
                        value={form.msmeUdyamNumber}
                        disabled={isLocked}
                        maxLength={19}
                        onChange={(e) => setField("msmeUdyamNumber", e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ""))}
                        className={`${inputClass("msmeUdyamNumber")} font-mono`}
                        placeholder="UDYAM-MH-01-0001234"
                      />
                      <FieldError field="msmeUdyamNumber" />
                    </div>
                    <DocumentRow
                      docType="msme"
                      title="MSME / Udyam certificate"
                      uploaded={docs.msme}
                      locked={isLocked}
                      uploading={uploading === "msme"}
                      disabled={busy}
                      onUpload={handleUpload}
                      onView={handleView}
                    />
                  </>
                ) : null}

                {form.businessProofType === "HOTEL_AGREEMENT" ? (
                  <>
                    <DocumentRow
                      docType="agreement"
                      title="Hotel agreement document"
                      uploaded={docs.agreement}
                      locked={isLocked}
                      uploading={uploading === "agreement"}
                      disabled={busy}
                      onUpload={handleUpload}
                      onView={handleView}
                    />
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">Agreement valid till</label>
                      <input
                        type="date"
                        value={form.agreementValidTill}
                        disabled={isLocked}
                        onChange={(e) => setField("agreementValidTill", e.target.value)}
                        className={`${inputClass("agreementValidTill")} appearance-none`}
                        style={{ colorScheme: "light" }}
                      />
                      {req.agreementExpiryAction ? (
                        <p className="mt-1.5 text-xs text-gray-500">
                          We will remind you before the agreement expires. Upload the renewed agreement in time to keep hotel features on.
                        </p>
                      ) : null}
                    </div>
                  </>
                ) : null}

                {!form.businessProofType ? (
                  <p className="text-xs text-gray-500">Choose one of the options above.</p>
                ) : null}
              </Section>
            ) : null}

            {isLocked ? (
              <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 flex items-start gap-2 text-sm text-gray-700">
                <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                <span>Verified details are locked. Contact support if anything needs to change.</span>
              </div>
            ) : (
              <div className="space-y-2">
                {status === "submitted" ? (
                  <p className="text-xs text-amber-700">
                    Your details are under review. Changing anything now takes them out of review and you will need to submit again.
                  </p>
                ) : null}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => saveDraft()}
                    disabled={busy || !isDirty}
                    className="w-full py-3.5 rounded-lg border border-gray-300 bg-white text-sm font-bold text-gray-900 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                  >
                    {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={busy || (status === "submitted" && !isDirty)}
                    className="w-full py-3.5 rounded-lg text-white text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                    style={{
                      background: "linear-gradient(135deg, rgba(var(--module-theme-rgb,37,99,235),0.9), var(--module-theme-color,#2563EB))",
                      boxShadow: "0 10px 22px rgba(var(--module-theme-rgb,37,99,235),0.28)",
                    }}
                  >
                    {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                    Submit for review
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {preview ? (
        <div className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4" onClick={() => setPreview(null)}>
          <div
            className="bg-white rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
              <p className="text-sm font-semibold text-gray-900">{preview.title}</p>
              <button type="button" onClick={() => setPreview(null)} className="p-1.5 rounded-full hover:bg-gray-100" aria-label="Close">
                <X className="w-5 h-5 text-gray-700" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-auto bg-gray-50 flex items-center justify-center">
              {preview.type.startsWith("image/") ? (
                <img src={preview.url} alt={preview.title} className="max-w-full max-h-[75vh] object-contain" />
              ) : preview.type === "application/pdf" ? (
                <iframe src={preview.url} title={preview.title} className="w-full h-[75vh]" />
              ) : (
                <a href={preview.url} target="_blank" rel="noreferrer" className="m-6 text-sm text-blue-600 underline">
                  Open document
                </a>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function Section({ step, title, children }) {
  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-4 space-y-4 md:p-6">
      <div className="flex items-center gap-2">
        <span className="h-6 w-6 rounded-full bg-gray-900 text-white text-xs font-bold flex items-center justify-center">{step}</span>
        <h2 className="text-base font-bold text-gray-900">{title}</h2>
      </div>
      {children}
    </div>
  )
}

function StatusBanner({ status, kyc }) {
  if (status === "approved") {
    return (
      <div className="rounded-2xl bg-green-50 border border-green-200 px-4 py-3 flex items-start gap-3">
        <ShieldCheck className="w-5 h-5 text-green-700 shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-green-900">Your business is verified</p>
          <p className="text-xs text-green-800 mt-1">
            Hotel features are unlocked.{kyc?.reviewedAt ? ` Approved on ${formatDateTime(kyc.reviewedAt)}.` : ""}
          </p>
        </div>
      </div>
    )
  }
  if (status === "submitted") {
    return (
      <div className="rounded-2xl bg-[#ffe9b3] px-4 py-3 flex items-start gap-3">
        <Clock className="w-5 h-5 text-gray-900 shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-gray-900">Under review</p>
          <p className="text-xs text-gray-700 mt-1">
            We are checking your documents.{kyc?.submittedAt ? ` Submitted on ${formatDateTime(kyc.submittedAt)}.` : ""}
          </p>
        </div>
      </div>
    )
  }
  if (status === "rejected" || status === "resubmit") {
    return (
      <div className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 flex items-start gap-3">
        <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-semibold text-red-900">
            {status === "rejected" ? "Verification rejected" : "Changes needed"}
          </p>
          <p className="text-xs text-red-800 mt-1">
            {kyc?.rejectionReason || "Please review your details and submit again."}
          </p>
        </div>
      </div>
    )
  }
  return (
    <div className="rounded-2xl bg-blue-50 border border-blue-100 px-4 py-3 flex items-start gap-3">
      <ShieldCheck className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
      <div>
        <p className="text-sm font-semibold text-gray-900">Verify your business</p>
        <p className="text-xs text-gray-700 mt-1">
          Fill in the details below, upload the documents and submit for review.
        </p>
      </div>
    </div>
  )
}

function DocumentRow({ docType, title, help, uploaded, locked, uploading, disabled, onUpload, onView }) {
  const inputRef = useRef(null)
  return (
    <div className="rounded-xl border border-dashed border-gray-300 p-3">
      <div className="flex items-center gap-3">
        <div className={`h-9 w-9 shrink-0 rounded-lg flex items-center justify-center ${uploaded ? "bg-green-50" : "bg-gray-100"}`}>
          {uploaded ? <CheckCircle2 className="w-5 h-5 text-green-600" /> : <FileText className="w-5 h-5 text-gray-500" />}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-gray-900">{title}</p>
          <p className="text-xs text-gray-500">{uploaded ? "Uploaded" : "Not uploaded"} · JPG, PNG, WEBP or PDF, max 10 MB</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {uploaded ? (
            <button
              type="button"
              onClick={() => onView(docType, title)}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-gray-300 text-xs font-semibold text-gray-800 hover:bg-gray-50"
            >
              <Eye className="w-3.5 h-3.5" /> View
            </button>
          ) : null}
          {!locked ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-gray-900 text-white text-xs font-semibold hover:bg-black disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              {uploaded ? "Replace" : "Upload"}
            </button>
          ) : null}
          <input
            ref={inputRef}
            type="file"
            accept={FILE_ACCEPT}
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              onUpload(docType, file)
            }}
          />
        </div>
      </div>
      {help ? <p className="mt-2 text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2">{help}</p> : null}
    </div>
  )
}
