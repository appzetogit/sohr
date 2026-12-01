import { useEffect, useState } from "react"
import QRCode from "qrcode"

/**
 * Renders a QR code image for a URL. Kept tiny on purpose so the QR library
 * can be swapped without touching the pages that use it.
 */
export default function SpotQrCode({ value, size = 240, className = "" }) {
  const [dataUrl, setDataUrl] = useState("")
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setFailed(false)
    if (!value) {
      setDataUrl("")
      return undefined
    }
    QRCode.toDataURL(String(value), { margin: 1, width: size })
      .then((url) => {
        if (!cancelled) setDataUrl(url)
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl("")
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [value, size])

  if (!dataUrl) {
    return (
      <div
        className={`flex items-center justify-center bg-gray-50 border border-dashed border-gray-300 text-[10px] text-gray-400 ${className}`}
        style={{ width: size, height: size, maxWidth: "100%" }}
      >
        {failed ? "QR unavailable" : value ? "Loading QR..." : "No QR link"}
      </div>
    )
  }

  return (
    <img
      src={dataUrl}
      alt="QR code"
      width={size}
      height={size}
      className={className}
      style={{ maxWidth: "100%", height: "auto" }}
    />
  )
}
