import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Share2, Users, Wallet, CircleCheck, Clock3, CircleX } from "lucide-react";
import AnimatedPage from "@food/components/user/AnimatedPage";
import { Button } from "@food/components/ui/button";
import { Card, CardContent } from "@food/components/ui/card";
import { useCompanyName } from "@food/hooks/useCompanyName";
import { useProfile } from "@food/context/ProfileContext";
import { toast } from "sonner";
import { userAPI } from "@food/api";

const statusMeta = {
  credited: {
    label: "Credited",
    icon: CircleCheck,
    className: "bg-green-100 text-green-700 dark:bg-green-900/20 dark:text-green-300",
  },
  pending: {
    label: "Pending",
    icon: Clock3,
    className: "bg-amber-100 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300",
  },
  rejected: {
    label: "Rejected",
    icon: CircleX,
    className: "bg-red-100 text-red-700 dark:bg-red-900/20 dark:text-red-300",
  },
};

const EARNINGS_PAGE_SIZE = 20;

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "Friend";

const formatMoney = (value) => {
  const n = Number(value) || 0;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
};

export default function ReferEarn() {
  const { userProfile } = useProfile();
  const companyName = useCompanyName();
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({
    referralCount: 0,
    totalReferralEarnings: 0,
    rewardAmount: 0,
    totalInvited: 0,
    creditedCount: 0,
    pendingCount: 0,
    rejectedCount: 0,
  });
  const [invitedFriends, setInvitedFriends] = useState([]);
  // Per-order commission earned from friends' orders.
  const [earnings, setEarnings] = useState({
    program: null,
    totalEarned: 0,
    earningOrders: 0,
    items: [],
    page: 1,
    pages: 1,
  });
  const [loadingEarnings, setLoadingEarnings] = useState(false);

  const loadEarnings = async (page = 1) => {
    setLoadingEarnings(true);
    try {
      const res = await userAPI.getReferralEarnings({ page, limit: EARNINGS_PAGE_SIZE });
      const data = res?.data?.data || {};
      const nextItems = Array.isArray(data.items) ? data.items : [];
      const pagination = data.pagination || {};
      const pages =
        Number(pagination.pages) ||
        Number(pagination.totalPages) ||
        (Number(pagination.total) ? Math.ceil(Number(pagination.total) / EARNINGS_PAGE_SIZE) : 1);
      setEarnings((prev) => ({
        program: data.program || null,
        totalEarned: Number(data.totalEarned) || 0,
        earningOrders: Number(data.earningOrders) || 0,
        items: page > 1 ? [...prev.items, ...nextItems] : nextItems,
        page,
        pages: pages || 1,
      }));
    } catch (error) {
      if (page > 1) {
        toast.error(error?.response?.data?.message || "Failed to load more earnings");
      }
    } finally {
      setLoadingEarnings(false);
    }
  };

  useEffect(() => {
    loadEarnings(1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        setLoading(true);
        const res = await userAPI.getReferralDetails();
        const nextStats = res?.data?.data?.stats || {};
        const nextInvited = res?.data?.data?.invitedFriends || [];
        if (!cancelled) {
          setStats({
            referralCount: Number(nextStats.referralCount) || 0,
            totalReferralEarnings: Number(nextStats.totalReferralEarnings) || 0,
            rewardAmount: Number(nextStats.rewardAmount) || 0,
            totalInvited: Number(nextStats.totalInvited) || 0,
            creditedCount: Number(nextStats.creditedCount) || 0,
            pendingCount: Number(nextStats.pendingCount) || 0,
            rejectedCount: Number(nextStats.rejectedCount) || 0,
          });
          setInvitedFriends(Array.isArray(nextInvited) ? nextInvited : []);
        }
      } catch (error) {
        if (!cancelled) {
          setStats((prev) => ({ ...prev }));
          setInvitedFriends([]);
          toast.error("Failed to load referral details");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  const refId = userProfile?._id || userProfile?.id || userProfile?.referralCode || "";
  const referralLink = refId
    ? `${window.location.origin}/food/user/auth/login?ref=${encodeURIComponent(String(refId))}`
    : "";

  const shareText = useMemo(() => {
    const rewardText = stats.rewardAmount > 0 ? `\u20B9${stats.rewardAmount}` : "rewards";
    return `Join ${companyName} and earn ${rewardText}.`;
  }, [companyName, stats.rewardAmount]);

  const handleShare = async () => {
    if (!referralLink) {
      toast.error("Referral link unavailable");
      return;
    }
    try {
      if (navigator.share) {
        await navigator.share({
          title: `${companyName} referral`,
          text: shareText,
          url: referralLink,
        });
        return;
      }

      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(`${shareText} ${referralLink}`);
        toast.success("Referral link copied");
      }

      const fallbackUrl = `https://wa.me/?text=${encodeURIComponent(`${shareText} ${referralLink}`)}`;
      window.open(fallbackUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      if (error?.name !== "AbortError") {
        toast.error("Unable to share right now");
      }
    }
  };

  return (
    <AnimatedPage className="min-h-screen bg-[#f5f5f5] dark:bg-[#0a0a0a]">
      <div className="max-w-md mx-auto px-4 py-4 pb-24">
        <div className="flex items-center gap-3 mb-5">
          <Link to="/user/profile">
            <Button variant="ghost" size="icon" className="h-8 w-8 p-0">
              <ArrowLeft className="h-5 w-5 text-black dark:text-white" />
            </Button>
          </Link>
          <h1 className="text-xl font-bold text-black dark:text-white">Refer & Earn</h1>
        </div>

        <Card className="bg-white dark:bg-[#1a1a1a] rounded-2xl border-0 dark:border-gray-800 shadow-sm mb-3">
          <CardContent className="p-4">
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Invite friends and earn when they sign up.
            </p>
            {earnings.program?.enabled ? (
              <p className="mt-1 text-sm font-semibold text-[#EB590E]">
                Earn {Number(earnings.program.percent) || 0}% on every order your friends place
                {Number(earnings.program.validityDays) > 0 ? (
                  <span className="block text-[11px] font-normal text-gray-500 dark:text-gray-400">
                    For {Number(earnings.program.validityDays)} days after they join
                  </span>
                ) : null}
              </p>
            ) : null}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <div className="rounded-xl bg-gray-50 dark:bg-gray-800/50 p-3">
                <p className="text-[11px] text-gray-500 dark:text-gray-400">Reward per invite</p>
                <p className="text-lg font-bold text-[#EB590E]">{"\u20B9"}{stats.rewardAmount}</p>
              </div>
              <div className="rounded-xl bg-gray-50 dark:bg-gray-800/50 p-3">
                <p className="text-[11px] text-gray-500 dark:text-gray-400">Referral earnings</p>
                <p className="text-lg font-bold text-green-600 dark:text-green-400">
                  {"\u20B9"}{stats.totalReferralEarnings}
                </p>
              </div>
            </div>
            <Button
              type="button"
              onClick={handleShare}
              disabled={!referralLink}
              className="w-full mt-3 h-11 rounded-xl bg-[#EB590E] hover:bg-[#d84f0a]"
            >
              <Share2 className="h-4 w-4 mr-2" />
              Share Invite
            </Button>
          </CardContent>
        </Card>

        <div className="grid grid-cols-3 gap-2 mb-3">
          <Card className="border-0 shadow-sm bg-white dark:bg-[#1a1a1a]">
            <CardContent className="p-3">
              <div className="flex items-center gap-2 text-gray-500 dark:text-gray-400 text-[11px]">
                <Users className="h-3.5 w-3.5" />
                Invited
              </div>
              <p className="text-xl font-bold text-gray-900 dark:text-white mt-1">{stats.totalInvited}</p>
            </CardContent>
          </Card>
          <Card className="border-0 shadow-sm bg-white dark:bg-[#1a1a1a]">
            <CardContent className="p-3">
              <div className="flex items-center gap-2 text-gray-500 dark:text-gray-400 text-[11px]">
                <CircleCheck className="h-3.5 w-3.5" />
                Credited
              </div>
              <p className="text-xl font-bold text-gray-900 dark:text-white mt-1">{stats.creditedCount}</p>
            </CardContent>
          </Card>
          <Card className="border-0 shadow-sm bg-white dark:bg-[#1a1a1a]">
            <CardContent className="p-3">
              <div className="flex items-center gap-2 text-gray-500 dark:text-gray-400 text-[11px]">
                <Wallet className="h-3.5 w-3.5" />
                Total
              </div>
              <p className="text-xl font-bold text-gray-900 dark:text-white mt-1">{"\u20B9"}{stats.totalReferralEarnings}</p>
            </CardContent>
          </Card>
        </div>

        {earnings.program?.enabled ? (
          <Card className="bg-white dark:bg-[#1a1a1a] rounded-2xl border-0 dark:border-gray-800 shadow-sm mb-3">
            <CardContent className="p-4">
              <div className="flex items-start justify-between gap-3 mb-3">
                <div>
                  <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Order Earnings</h2>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                    {earnings.earningOrders} order{earnings.earningOrders === 1 ? "" : "s"} from friends
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">Total earned</p>
                  <p className="text-lg font-bold text-green-600 dark:text-green-400">
                    {"₹"}{formatMoney(earnings.totalEarned)}
                  </p>
                </div>
              </div>

              {earnings.items.length === 0 ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {loadingEarnings ? "Loading earnings..." : "No order earnings yet."}
                </p>
              ) : (
                <div className="space-y-2">
                  {earnings.items.map((item) => {
                    const reversed = item?.status === "reversed";
                    const date = item?.date ? new Date(item.date) : null;
                    const dateText = date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : "";
                    return (
                      <div
                        key={item?.id || item?.orderId}
                        className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 dark:border-gray-800 px-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                            {firstName(item?.friendName)}
                          </p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                            Order #{item?.orderDisplayId || item?.orderId || "-"}
                            {dateText ? ` · ${dateText}` : ""}
                          </p>
                        </div>
                        <div className="text-right shrink-0">
                          <p
                            className={`text-sm font-semibold ${
                              reversed
                                ? "text-gray-400 line-through"
                                : "text-green-600 dark:text-green-400"
                            }`}
                          >
                            {reversed ? "" : "+"}{"₹"}{formatMoney(item?.amount)}
                          </p>
                          {reversed ? (
                            <p className="text-[10px] font-medium text-red-500">refunded</p>
                          ) : Number(item?.percent) > 0 ? (
                            <p className="text-[10px] text-gray-500 dark:text-gray-400">{Number(item.percent)}%</p>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                  {earnings.page < earnings.pages ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={loadingEarnings}
                      onClick={() => loadEarnings(earnings.page + 1)}
                      className="w-full h-9 text-sm text-[#EB590E]"
                    >
                      {loadingEarnings ? "Loading..." : "Load more"}
                    </Button>
                  ) : null}
                </div>
              )}
            </CardContent>
          </Card>
        ) : null}

        <Card className="bg-white dark:bg-[#1a1a1a] rounded-2xl border-0 dark:border-gray-800 shadow-sm">
          <CardContent className="p-4">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">Invited Friends Status</h2>

            {loading ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">Loading referrals...</p>
            ) : invitedFriends.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No invited friends yet. Share your referral to start earning.
              </p>
            ) : (
              <div className="space-y-2">
                {invitedFriends.map((item) => {
                  const meta = statusMeta[item?.status] || statusMeta.pending;
                  const StatusIcon = meta.icon;
                  const invitedDate = item?.invitedAt ? new Date(item.invitedAt) : null;
                  const dateText =
                    invitedDate && !Number.isNaN(invitedDate.getTime())
                      ? invitedDate.toLocaleDateString()
                      : "-";

                  return (
                    <div
                      key={item?.id || item?.refereeId}
                      className="rounded-xl border border-gray-200 dark:border-gray-800 p-3"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                            {item?.name || "Friend"}
                          </p>
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                            {item?.phone || "Phone hidden"}
                          </p>
                          <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">Invited on {dateText}</p>
                        </div>
                        <div className="text-right">
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-full ${meta.className}`}
                          >
                            <StatusIcon className="h-3 w-3" />
                            {meta.label}
                          </span>
                          <p className="text-xs mt-2 text-gray-700 dark:text-gray-300">
                            Earned: {"\u20B9"}{Number(item?.earnedAmount) || 0}
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </AnimatedPage>
  );
}

