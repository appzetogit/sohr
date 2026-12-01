import { useEffect, useRef, useState } from "react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { Loader2, BedDouble, AlertCircle } from "lucide-react"
import AnimatedPage from "@food/components/user/AnimatedPage"
import { Button } from "@food/components/ui/button"
import { userAPI } from "@food/api"
import { ensureValidAccessToken, isModuleAuthenticated } from "@food/utils/auth"
import { setHotelSession, setPostLoginRedirect } from "@food/utils/hotelSession"

const LOGIN_PATH = "/food/user/auth/login"

/**
 * Landing page for room / table QR codes:
 *   /food/user/hotel?r=<restaurantId>&s=<spotId>&sig=<sig>
 * Exchanges the QR for a hotel session, stores it, then opens the restaurant menu.
 */
export default function HotelLanding() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const [status, setStatus] = useState("loading") // loading | success | error
  const [error, setError] = useState("")
  const [session, setSession] = useState(null)
  const startedRef = useRef(false)

  const r = searchParams.get("r") || ""
  const s = searchParams.get("s") || ""
  const sig = searchParams.get("sig") || ""

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    const goLogin = () => {
      setPostLoginRedirect(`${location.pathname}${location.search}`)
      navigate(LOGIN_PATH, { replace: true, state: { from: `${location.pathname}${location.search}` } })
    }

    const start = async () => {
      if (!r || !s || !sig) {
        setStatus("error")
        setError("This QR code is incomplete. Please scan the QR code at your room or table again.")
        return
      }

      if (!isModuleAuthenticated("user")) {
        goLogin()
        return
      }
      const token = await ensureValidAccessToken("user")
      if (!token) {
        goLogin()
        return
      }

      try {
        const res = await userAPI.startHotelSession({ r, s, sig })
        const data = res?.data?.data || {}
        if (!data.hotelSessionToken || !data.restaurantId) {
          throw new Error("Invalid response")
        }
        const stored = setHotelSession({
          token: data.hotelSessionToken,
          restaurantId: data.restaurantId,
          restaurantName: data.restaurantName,
          spotLabel: data.spot?.label,
          expiresInSeconds: data.expiresInSeconds,
        })
        setSession(stored)
        setStatus("success")
        setTimeout(() => {
          navigate(`/food/user/restaurants/${encodeURIComponent(String(data.restaurantId))}`, { replace: true })
        }, 1500)
      } catch (err) {
        if (err?.response?.status === 401) {
          goLogin()
          return
        }
        setStatus("error")
        setError(
          err?.response?.data?.message ||
            "This QR code is invalid or has expired. Please scan the QR code at your room or table again.",
        )
      }
    }

    start()
  }, [r, s, sig, navigate, location.pathname, location.search])

  return (
    <AnimatedPage className="min-h-screen bg-[#f5f5f5] dark:bg-[#0a0a0a] flex items-center justify-center px-4">
      <div className="w-full max-w-md bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-sm p-6 text-center">
        {status === "loading" && (
          <>
            <Loader2 className="h-8 w-8 mx-auto animate-spin text-[#EB590E]" />
            <p className="mt-3 text-sm text-gray-600 dark:text-gray-300">Checking your QR code...</p>
          </>
        )}

        {status === "success" && session && (
          <>
            <div className="h-12 w-12 mx-auto rounded-full bg-orange-50 dark:bg-orange-950/30 flex items-center justify-center">
              <BedDouble className="h-6 w-6 text-[#EB590E]" />
            </div>
            <p className="mt-3 text-base font-semibold text-gray-900 dark:text-white">
              You're ordering at {session.restaurantName || "this hotel"}
              {session.spotLabel ? ` · ${session.spotLabel}` : ""}
            </p>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Opening the menu...</p>
          </>
        )}

        {status === "error" && (
          <>
            <AlertCircle className="h-8 w-8 mx-auto text-red-500" />
            <p className="mt-3 text-sm font-medium text-red-600 dark:text-red-400">{error}</p>
            <Button
              type="button"
              onClick={() => navigate("/food/user", { replace: true })}
              className="w-full mt-4 h-11 rounded-xl bg-[#EB590E] hover:bg-[#d84f0a]"
            >
              Go to Home
            </Button>
          </>
        )}
      </div>
    </AnimatedPage>
  )
}
