import { useEffect, useState, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  getMemberById,
  getPaymentsForMember,
  getAttendanceForMember,
  renewMember,
  getLockerForMember,
  updateMember,
  freezeMember,
  unfreezeMember,
  recoverMalformedFreeze,
  archiveMember,
  restoreMember,
} from '../api/client';
import { useAuth } from '../context/authContext';
import {
  PLAN_PRICES,
  getRenewalContext,
  getPaymentBounds,
  calculateRenewalSummary,
} from '../utils/calculateNewExpiry';
import { formatLocalDate, parseLocalDate, toLocalDateKey, toLocalStartOfDay } from '../utils/dateUtils';
import { subscribeToStorageKeys } from '../utils/storageSync';
import StatusBadge from '../components/StatusBadge';
import MemberCard from '../components/MemberCard';
import SmsModal from '../components/SmsModal';
import { addDays, differenceInCalendarDays, format } from 'date-fns';
import {
  CreditCard,
  History,
  Printer,
  CheckCircle2,
  ArrowLeft,
  RefreshCw,
  Receipt,
  ShieldAlert,
  X,
  MessageSquare,
  Phone,
  Layers,
  Edit3,
  Snowflake,
  Play,
  Archive,
  RotateCcw,
} from 'lucide-react';

export default function MemberProfile() {
  const { t } = useTranslation();
  const { id } = useParams();
  const { user, isOwner } = useAuth();
  const [member, setMember] = useState(null);
  const [selectedPlan, setSelectedPlan] = useState('monthly');
  const [payments, setPayments] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('cash');
  const [error, setError] = useState(null);
  const [successMsg, setSuccessMsg] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [showCardModal, setShowCardModal] = useState(false);
  const [showSmsModal, setShowSmsModal] = useState(false);
  const [lockerInfo, setLockerInfo] = useState(null);

  // Phase 2 Lifecycle Modals State
  const [lifecycleError, setLifecycleError] = useState(null);
  const [lifecycleSuccess, setLifecycleSuccess] = useState(null);
  const [lifecycleSubmitting, setLifecycleSubmitting] = useState(false);

  const [showEditModal, setShowEditModal] = useState(false);
  const [editForm, setEditForm] = useState({ fullName: '', phone: '', emergencyContact: '', address: '' });

  const [showFreezeModal, setShowFreezeModal] = useState(false);
  const [freezeReason, setFreezeReason] = useState('');
  const [freezeDate, setFreezeDate] = useState(toLocalDateKey());
  const [unfreezeDate, setUnfreezeDate] = useState(toLocalDateKey());

  const [showArchiveModal, setShowArchiveModal] = useState(false);
  const [archiveReason, setArchiveReason] = useState('');
  const [archiveConfirmed, setArchiveConfirmed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  function getDefaultRenewalAmount(m, plan) {
    if (plan !== 'yearly') return PLAN_PRICES[plan];
    const ctx = getRenewalContext({ member: m, targetPlan: plan, today: new Date() });
    if (ctx.isInstallment && ctx.currentBalanceDue > 0) {
      return ctx.currentBalanceDue;
    }
    return 4000;
  }

  const refreshMemberData = useCallback(async () => {
    const m = await getMemberById(id);
    const [payList, attList] = await Promise.all([
      getPaymentsForMember(m._id),
      getAttendanceForMember(m._id),
    ]);
    const locker = getLockerForMember(m._id);
    return { m, payList, attList, locker };
  }, [id]);

  useEffect(() => {
    let active = true;
    refreshMemberData()
      .then(({ m, payList, attList, locker }) => {
        if (!active) return;
        setMember(m);
        setSelectedPlan(m.plan);
        setAmount(getDefaultRenewalAmount(m, m.plan));
        setPayments(payList);
        setAttendance(attList);
        setLockerInfo(locker);
      })
      .catch((err) => {
        if (active) console.error(err);
      });
    return () => {
      active = false;
    };
  }, [refreshMemberData, reloadNonce]);

  useEffect(() => {
    return subscribeToStorageKeys(
      ['balcha_gym_members', 'balcha_gym_payments', 'balcha_gym_attendance', 'balcha_gym_lockers'],
      () => {
        setReloadNonce((n) => n + 1);
      }
    );
  }, []);

  function handlePlanSelect(newPlan) {
    setSelectedPlan(newPlan);
    if (member) {
      setAmount(getDefaultRenewalAmount(member, newPlan));
    } else {
      setAmount(newPlan === 'yearly' ? 4000 : PLAN_PRICES[newPlan]);
    }
  }

  let renewalCtx = null;
  let paymentBounds = getPaymentBounds({ plan: selectedPlan });
  let renewalSummary = null;
  let previewValidationError = null;

  if (member && selectedPlan) {
    try {
      renewalCtx = getRenewalContext({
        member,
        targetPlan: selectedPlan,
        today: new Date(),
      });
      paymentBounds = getPaymentBounds({
        plan: selectedPlan,
        existingBalanceDue: renewalCtx.currentBalanceDue,
        isInstallment: renewalCtx.isInstallment,
      });
      renewalSummary = calculateRenewalSummary({
        member,
        plan: selectedPlan,
        amount,
        today: new Date(),
      });
    } catch (err) {
      previewValidationError = err.message;
    }
  }

  const previewNewExpiry = renewalSummary?.newExpiry || null;

  async function reloadMemberState() {
    const { m, payList, attList, locker } = await refreshMemberData();
    setMember(m);
    setSelectedPlan(m.plan);
    setAmount(getDefaultRenewalAmount(m, m.plan));
    setPayments(payList);
    setAttendance(attList);
    setLockerInfo(locker);
  }

  function openEditModal() {
    setLifecycleError(null);
    setEditForm({
      fullName: member.fullName || '',
      phone: member.phone || '',
      emergencyContact: member.emergencyContact || '',
      address: member.address || '',
    });
    setShowEditModal(true);
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    setLifecycleSubmitting(true);
    setLifecycleError(null);
    setLifecycleSuccess(null);
    try {
      await updateMember(member._id, editForm, user);
      await reloadMemberState();
      setShowEditModal(false);
      setLifecycleSuccess('Member contact details updated successfully.');
    } catch (err) {
      setLifecycleError(err.message);
    } finally {
      setLifecycleSubmitting(false);
    }
  }

  function openFreezeModal() {
    setLifecycleError(null);
    setFreezeReason('');
    setFreezeDate(toLocalDateKey());
    setUnfreezeDate(toLocalDateKey());
    setShowFreezeModal(true);
  }

  async function handleFreezeSubmit(e) {
    e.preventDefault();
    setLifecycleSubmitting(true);
    setLifecycleError(null);
    setLifecycleSuccess(null);
    try {
      if (member.isFrozen && member.hasMalformedFreeze) {
        await recoverMalformedFreeze(member._id, { note: freezeReason, actor: user });
        await reloadMemberState();
        setShowFreezeModal(false);
        setLifecycleSuccess(
          'Malformed freeze cleared without extending expiry. Freeze history flagged for review.'
        );
      } else if (member.isFrozen) {
        const updated = await unfreezeMember(member._id, { date: unfreezeDate, actor: user });
        await reloadMemberState();
        setShowFreezeModal(false);
        setLifecycleSuccess(
          `Membership unfrozen! Expiry extended to ${formatLocalDate(updated.expiryDate, 'MMM d, yyyy')}.`
        );
      } else {
        await freezeMember(member._id, { reason: freezeReason, date: freezeDate, actor: user });
        await reloadMemberState();
        setShowFreezeModal(false);
        setLifecycleSuccess('Membership frozen. Original expiry date is preserved.');
      }
    } catch (err) {
      setLifecycleError(err.message);
    } finally {
      setLifecycleSubmitting(false);
    }
  }

  function openArchiveModal() {
    setLifecycleError(null);
    setArchiveReason('');
    setArchiveConfirmed(false);
    setShowArchiveModal(true);
  }

  async function handleArchiveSubmit(e) {
    e.preventDefault();
    setLifecycleSubmitting(true);
    setLifecycleError(null);
    setLifecycleSuccess(null);
    try {
      if (member.isArchived) {
        await restoreMember(member._id, { reason: archiveReason, actor: user });
        await reloadMemberState();
        setShowArchiveModal(false);
        setLifecycleSuccess('Member restored from archive. Original expiry date preserved.');
      } else {
        const res = await archiveMember(member._id, { reason: archiveReason, actor: user });
        await reloadMemberState();
        setShowArchiveModal(false);
        const releasedText =
          res.releasedLockers.length > 0
            ? ` Released locker slot(s): ${res.releasedLockers.map((l) => `#${l.lockerNumber} S${l.slotNumber}`).join(', ')}.`
            : '';
        setLifecycleSuccess(`Member archived cleanly.${releasedText}`);
      }
    } catch (err) {
      setLifecycleError(err.message);
    } finally {
      setLifecycleSubmitting(false);
    }
  }

  async function handleRenew(e) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const validSummary = calculateRenewalSummary({
        member,
        plan: selectedPlan,
        amount,
        today: new Date(),
      });
      const res = await renewMember(member._id, {
        plan: selectedPlan,
        amount: validSummary.amount,
        method,
      });
      setSuccessMsg(
        `Payment recorded! Membership renewed under ${selectedPlan.toUpperCase()} plan until ${formatLocalDate(
          res.member.expiryDate,
          'MMM d, yyyy'
        )}`
      );
      const { m, payList, attList, locker } = await refreshMemberData();
      setMember(m);
      setSelectedPlan(m.plan);
      setAmount(getDefaultRenewalAmount(m, m.plan));
      setPayments(payList);
      setAttendance(attList);
      setLockerInfo(locker);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (!member) {
    return (
      <div className="p-16 text-center text-gym-muted">
        <RefreshCw size={24} className="animate-spin text-amber-500 mx-auto mb-3" />
        <div className="text-sm font-semibold">Loading member profile...</div>
      </div>
    );
  }

  const isPlanChanged = selectedPlan !== member.plan;
  const isYearly = selectedPlan === 'yearly';
  const balanceDue = member.balanceDue ?? 0;

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto">
      {/* Top Breadcrumb Link & Print Card Shortcut */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs md:text-sm font-bold text-gym-muted hover:text-gym-text transition-colors"
        >
          <ArrowLeft size={16} />
          <span>{t('profile.back')}</span>
        </Link>

        <div className="flex flex-wrap items-center gap-2">
          {!member.isArchived && (
            <button
              onClick={openEditModal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text transition-all shadow-sm"
            >
              <Edit3 size={14} className="text-amber-500" />
              <span>Edit Info</span>
            </button>
          )}

          {!member.isArchived && (member.isFrozen || member.status !== 'expired') && (
            !member.hasMalformedFreeze || isOwner ? (
              <button
                onClick={openFreezeModal}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all shadow-sm ${
                  member.hasMalformedFreeze
                    ? 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/50 text-amber-700 dark:text-amber-300'
                    : member.isFrozen
                    ? 'bg-cyan-500/15 hover:bg-cyan-500/25 border-cyan-500/50 text-cyan-700 dark:text-cyan-300'
                    : 'bg-gym-surface hover:bg-gym-hover border-gym-border text-gym-text'
                }`}
              >
                {member.isFrozen ? <Play size={14} className="text-cyan-500" /> : <Snowflake size={14} className="text-cyan-500" />}
                <span>
                  {member.hasMalformedFreeze
                    ? 'Recover Malformed Freeze'
                    : member.isFrozen
                    ? 'Unfreeze'
                    : 'Freeze'}
                </span>
              </button>
            ) : (
              <span className="inline-flex items-center px-3 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] font-bold text-amber-700 dark:text-amber-300">
                Owner Freeze Recovery Required
              </span>
            )
          )}

          {isOwner && (
            <button
              onClick={openArchiveModal}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all shadow-sm ${
                member.isArchived
                  ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/50 text-emerald-700 dark:text-emerald-300'
                  : 'bg-rose-500/10 hover:bg-rose-500/20 border-rose-500/40 text-rose-700 dark:text-rose-300'
              }`}
            >
              {member.isArchived ? <RotateCcw size={14} /> : <Archive size={14} />}
              <span>{member.isArchived ? 'Restore Member' : 'Archive Member'}</span>
            </button>
          )}

          {/* Send SMS Reminder Button */}
          {!member.isArchived && !member.isFrozen && (
            <button
              onClick={() => setShowSmsModal(true)}
              className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/40 text-xs font-bold text-amber-700 dark:text-amber-300 transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
            >
              <MessageSquare size={14} className="text-amber-500" />
              <span>{t('sms.title')}</span>
            </button>
          )}

          <button
            onClick={() => setShowCardModal(true)}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
          >
            <Printer size={14} className="text-amber-500" />
            <span>{t('profile.printCard')}</span>
          </button>
        </div>
      </div>

      {lifecycleSuccess && (
        <div className="bg-emerald-500/15 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 rounded-xl p-3 mb-5 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 size={16} className="shrink-0" />
          <span>{lifecycleSuccess}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: Member Overview & Renewal Form (5 cols) */}
        <div className="lg:col-span-5 flex flex-col gap-5">
          {/* Member Overview Card */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 md:p-6 shadow-sm">
            <div className="flex items-start gap-4 mb-4">
              <img
                src={member.photoUrl}
                alt={member.fullName}
                className="w-20 h-20 rounded-2xl object-cover border-2 border-gym-border shadow-md shrink-0"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-xl font-black text-gym-text truncate">{member.fullName}</h1>
                  <StatusBadge status={member.status} size="sm" />
                </div>
                <div className="font-mono text-sm font-bold text-amber-600 dark:text-amber-400 tracking-wider my-0.5">
                  {member.memberId}
                </div>
                <div className="text-xs text-gym-muted">
                  {t('common.joined')} {formatLocalDate(member.joinDate, 'MMMM d, yyyy')}
                </div>
              </div>
            </div>

            {/* Quick Details Grid */}
            <div className="grid grid-cols-2 gap-2.5 bg-gym-surface rounded-xl p-3.5 border border-gym-border text-xs">
              <div>
                <span className="text-gym-dim uppercase font-bold text-[10px] block">{t('common.phone')}</span>
                <span className="font-bold text-gym-text font-mono flex items-center gap-1 mt-0.5">
                  <Phone size={11} className="text-gym-dim" />
                  <span>{member.phone}</span>
                </span>
              </div>
              <div>
                <span className="text-gym-dim uppercase font-bold text-[10px] block">{t('common.plan')}</span>
                <span className="font-bold text-gym-text uppercase">{member.plan}</span>
              </div>
              <div>
                <span className="text-gym-dim uppercase font-bold text-[10px] block">{t('profile.expiryDate')}</span>
                <span className="font-bold text-gym-text">{formatLocalDate(member.expiryDate, 'MMM d, yyyy')}</span>
              </div>
              <div>
                <span className="text-gym-dim uppercase font-bold text-[10px] block">{t('profile.emergencyContact')}</span>
                <span className="font-medium text-gym-muted truncate block">{member.emergencyContact || '—'}</span>
              </div>
              <div className="col-span-2 pt-2 border-t border-gym-border/60 flex items-center justify-between">
                <span className="text-gym-dim uppercase font-bold text-[10px] flex items-center gap-1">
                  <Layers size={12} className="text-cyan-500" />
                  <span>Shoe Locker</span>
                </span>
                {lockerInfo ? (
                  <Link
                    to="/lockers"
                    className="font-bold text-cyan-600 dark:text-cyan-400 font-mono hover:underline flex items-center gap-1"
                  >
                    <span>{lockerInfo.slotLabel}</span>
                  </Link>
                ) : (
                  <Link
                    to="/lockers"
                    className="text-[11px] text-gym-dim hover:text-amber-500 font-semibold"
                  >
                    + Assign Locker
                  </Link>
                )}
              </div>
            </div>

            {/* Balance Due Notice if partial yearly */}
            {balanceDue > 0 && (
              <div className="mt-3.5 bg-amber-500/15 border border-amber-500/50 text-amber-900 dark:text-amber-200 rounded-xl p-3 text-xs">
                <div className="font-extrabold flex items-center justify-between">
                  <span>⚠️ Balance Due on Current Plan:</span>
                  <span className="font-mono text-amber-700 dark:text-amber-300 font-black">{balanceDue} {t('common.currency')}</span>
                </div>
                <div className="text-[11px] text-amber-800 dark:text-amber-300/80 mt-1">
                  Access is active for days paid so far.
                </div>
              </div>
            )}

            {member.isArchived && (
              <div className="mt-3.5 bg-slate-500/15 border border-slate-500/50 text-gym-text rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5 text-slate-300">
                  <Archive size={14} />
                  <span>ARCHIVED MEMBERSHIP — CHECK-IN & RENEWAL BLOCKED</span>
                </div>
                <div className="text-[11px] text-gym-muted">
                  Archived on <strong className="font-mono">{member.archiveDateKey || '—'}</strong> by{' '}
                  <strong>{member.archivedBy?.name || 'Owner'}</strong>
                </div>
                <div className="text-[11px] text-gym-muted">
                  Reason: <strong>{member.archiveReason || '—'}</strong>
                </div>
              </div>
            )}

            {member.isFrozen && member.hasMalformedFreeze && (
              <div className="mt-3.5 bg-amber-500/15 border border-amber-500/50 text-amber-900 dark:text-amber-200 rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5">
                  <Snowflake size={14} className="text-amber-500" />
                  <span>MALFORMED LEGACY FREEZE — RECOVERY REQUIRED</span>
                </div>
                <div className="text-[11px]">{member.malformedFreezeReason}</div>
              </div>
            )}

            {member.needsFreezeHistoryReview && (
              <div className="mt-3 bg-amber-500/10 border border-amber-500/40 text-amber-800 dark:text-amber-300 rounded-xl p-3 text-[11px] font-semibold">
                ⚠️ Freeze history review required: {member.freezeHistoryReviewReason}
              </div>
            )}

            {member.isFrozen && member.freezeState && !member.hasMalformedFreeze && (
              <div className="mt-3.5 bg-cyan-500/15 border border-cyan-500/50 text-cyan-900 dark:text-cyan-200 rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5">
                  <Snowflake size={14} className="text-cyan-500" />
                  <span>FROZEN MEMBERSHIP — CHECK-IN BLOCKED</span>
                </div>
                <div className="text-[11px]">
                  Frozen since <strong className="font-mono">{member.freezeState.frozenDateKey}</strong> by{' '}
                  <strong>{member.freezeState.frozenBy?.name || 'Staff'}</strong>
                </div>
                <div className="text-[11px]">
                  Reason: <strong>{member.freezeState.reason}</strong> • Original Expiry Preserved:{' '}
                  <strong className="font-mono">{formatLocalDate(member.freezeState.originalExpiryDate || member.expiryDate, 'MMM d, yyyy')}</strong>
                </div>
              </div>
            )}

            {member.needsFinancialReview && (
              <div className="mt-3 bg-amber-500/10 border border-amber-500/40 text-amber-800 dark:text-amber-300 rounded-xl p-3 text-[11px] font-semibold">
                ⚠️ Manual financial review flagged: {member.financialReviewReason}
              </div>
            )}
          </div>

          {/* Renewal & Plan Change Form Card */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 md:p-6 shadow-sm">
            <div className="flex items-center justify-between mb-4 border-b border-gym-border pb-3">
              <div className="flex items-center gap-2">
                <CreditCard size={18} className="text-amber-500" />
                <h2 className="text-sm font-extrabold uppercase tracking-wider text-gym-text">
                  {t('profile.renewMembership')}
                </h2>
              </div>
            </div>

            {successMsg && (
              <div className="bg-emerald-500/15 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 rounded-xl p-3 mb-4 text-xs font-bold flex items-center gap-2">
                <CheckCircle2 size={16} className="shrink-0" />
                <span>{successMsg}</span>
              </div>
            )}

            {error && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-4 text-xs font-bold flex items-center gap-2">
                <ShieldAlert size={16} className="shrink-0 text-rose-500" />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleRenew} className="flex flex-col gap-3.5">
              {/* Renewal Plan Selection Pills */}
              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1.5">
                  {t('profile.selectRenewPlan')}
                </label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => handlePlanSelect('monthly')}
                    className={`p-2.5 rounded-xl border text-center transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 ${
                      selectedPlan === 'monthly'
                        ? 'bg-amber-500/15 border-amber-500 ring-1 ring-amber-500 text-gym-text shadow-sm'
                        : 'bg-gym-surface border-gym-border text-gym-muted hover:text-gym-text hover:bg-gym-hover'
                    }`}
                  >
                    <div className="text-xs font-black uppercase">Monthly</div>
                    <div className="text-[11px] font-bold font-mono text-amber-600 dark:text-amber-400 mt-0.5">
                      800 ETB
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => handlePlanSelect('quarterly')}
                    className={`p-2.5 rounded-xl border text-center transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 ${
                      selectedPlan === 'quarterly'
                        ? 'bg-amber-500/15 border-amber-500 ring-1 ring-amber-500 text-gym-text shadow-sm'
                        : 'bg-gym-surface border-gym-border text-gym-muted hover:text-gym-text hover:bg-gym-hover'
                    }`}
                  >
                    <div className="text-xs font-black uppercase">Quarterly</div>
                    <div className="text-[11px] font-bold font-mono text-amber-600 dark:text-amber-400 mt-0.5">
                      2,200 ETB
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => handlePlanSelect('yearly')}
                    className={`p-2.5 rounded-xl border text-center transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 relative ${
                      selectedPlan === 'yearly'
                        ? 'bg-amber-500/15 border-amber-500 ring-1 ring-amber-500 text-gym-text shadow-sm'
                        : 'bg-gym-surface border-gym-border text-gym-muted hover:text-gym-text hover:bg-gym-hover'
                    }`}
                  >
                    <span className="absolute -top-2 right-1 text-[7px] font-black uppercase px-1 py-0.2 rounded bg-rose-600 text-white">
                      Partial OK
                    </span>
                    <div className="text-xs font-black uppercase">Yearly</div>
                    <div className="text-[11px] font-bold font-mono text-amber-600 dark:text-amber-400 mt-0.5">
                      8,000 ETB
                    </div>
                  </button>
                </div>
              </div>

              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="text-xs font-bold text-gym-muted">{t('common.amount')} ({t('common.currency')}) *</label>
                  <span className="text-[10px] text-gym-dim font-bold">
                    {!isYearly
                      ? `${PLAN_PRICES[selectedPlan]} ${t('common.currency')}`
                      : renewalCtx?.isInstallment
                      ? `Installment (${paymentBounds.min}–${paymentBounds.max} ${t('common.currency')})`
                      : `New yearly (${paymentBounds.min}–${paymentBounds.max} ${t('common.currency')})`}
                  </span>
                </div>
                <input
                  type="number"
                  min={paymentBounds.min}
                  max={paymentBounds.max}
                  step="any"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  required
                  className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm font-mono font-bold text-amber-600 dark:text-amber-400 focus:outline-none transition-all"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">{t('register.paymentMethod')}</label>
                <select
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                  className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text focus:outline-none transition-all font-medium"
                >
                  <option value="cash">💵 {t('common.cash')}</option>
                  <option value="mobile_money">📱 {t('common.mobileMoney')}</option>
                  <option value="other">💳 {t('common.other')}</option>
                </select>
              </div>

              {/* Renewal Math Preview Callout */}
              <div className="bg-gym-surface rounded-xl p-3 border border-gym-border text-xs space-y-1">
                <div className="flex justify-between items-center">
                  <span className="text-gym-muted">{t('common.endDate')}:</span>
                  <strong className="text-emerald-600 dark:text-emerald-400 font-mono font-extrabold text-sm">
                    {previewNewExpiry ? format(previewNewExpiry, 'MMM d, yyyy') : '—'}
                  </strong>
                </div>
                {isPlanChanged && (
                  <div className="text-[11px] text-cyan-600 dark:text-cyan-400 font-semibold">
                    ✨ {member.plan.toUpperCase()} → {selectedPlan.toUpperCase()}
                  </div>
                )}
                {previewValidationError && (
                  <div className="text-[11px] text-rose-600 dark:text-rose-400 font-semibold pt-1 border-t border-gym-border">
                    {previewValidationError}
                  </div>
                )}
                {!previewValidationError && isYearly && renewalSummary && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-300 font-medium pt-1 border-t border-gym-border flex justify-between">
                    <span>{renewalSummary.isInstallment ? 'Installment remaining balance:' : 'New cycle balance due:'}</span>
                    <strong className="font-mono">{renewalSummary.newBalanceDue} {t('common.currency')}</strong>
                  </div>
                )}
                {renewalCtx?.priorUnpaidBalance > 0 && (
                  <div className="text-[11px] text-gym-muted pt-1 border-t border-gym-border">
                    Prior unpaid balance ({renewalCtx.priorUnpaidBalance} {t('common.currency')}) will remain preserved in financial history.
                  </div>
                )}
              </div>

              {(member.isFrozen || member.isArchived) && (
                <div className="bg-amber-500/15 border border-amber-500/50 text-amber-900 dark:text-amber-200 rounded-xl p-3 text-xs font-bold">
                  {member.isArchived
                    ? 'Restore this archived member before processing a renewal.'
                    : 'Unfreeze this membership before processing a renewal.'}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting || member.isFrozen || member.isArchived}
                className="w-full py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white font-black text-xs md:text-sm tracking-wide shadow-md transition-all disabled:opacity-50 mt-1 focus:outline-none focus:ring-2 focus:ring-amber-500"
              >
                {submitting ? t('common.loading') : t('profile.renewBtn')}
              </button>
            </form>
          </div>
        </div>

        {/* Right Column: Detailed Logs (Payments & Attendance) (7 cols) */}
        <div className="lg:col-span-7 flex flex-col gap-5">
          {/* Payment History Table */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
              <Receipt size={16} className="text-amber-500" />
              <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">{t('profile.paymentHistory')}</h2>
            </div>

            <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-card">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-gym-surface text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                    <th className="py-2.5 px-3">{t('common.date')}</th>
                    <th className="py-2.5 px-3">{t('common.amount')}</th>
                    <th className="py-2.5 px-3">{t('register.paymentMethod')}</th>
                    <th className="py-2.5 px-3">{t('common.endDate')}</th>
                    <th className="py-2.5 px-3 text-right">Balance Due</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gym-border">
                  {payments.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-gym-dim">
                        {t('profile.noPayments')}
                      </td>
                    </tr>
                  ) : (
                    payments.map((p) => (
                      <tr key={p._id} className="hover:bg-gym-surface/60 transition-colors">
                        <td className="py-2.5 px-3 text-gym-text font-mono text-[11px]">
                          {formatLocalDate(p.createdAt, 'MMM d, yyyy', '—')}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-emerald-600 dark:text-emerald-400">
                          {p.amount} {t('common.currency')}
                        </td>
                        <td className="py-2.5 px-3 text-gym-muted capitalize">
                          {p.method.replace('_', ' ')}
                        </td>
                        <td className="py-2.5 px-3 text-gym-text font-medium">
                          {formatLocalDate(p.coversUntil, 'MMM d, yyyy', '—')}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-[11px]">
                          {p.isPartial ? (
                            <span className="text-amber-600 dark:text-amber-400">{p.balanceDue} {t('common.currency')}</span>
                          ) : (
                            <span className="text-gym-dim">Paid Full</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Attendance History Table */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
              <History size={16} className="text-cyan-500" />
              <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">{t('profile.attendanceHistory')}</h2>
            </div>

            <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-card">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-gym-surface text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                    <th className="py-2.5 px-3">{t('common.date')}</th>
                    <th className="py-2.5 px-3">{t('attendance.checkIn')}</th>
                    <th className="py-2.5 px-3 text-right">{t('attendance.checkOut')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gym-border">
                  {attendance.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-8 text-center text-gym-dim">
                        {t('profile.noAttendance')}
                      </td>
                    </tr>
                  ) : (
                    attendance.map((a) => (
                      <tr key={a._id} className="hover:bg-gym-surface/60 transition-colors">
                        <td className="py-2.5 px-3 font-mono font-bold text-gym-text text-[11px]">
                          {a.date}
                        </td>
                        <td className="py-2.5 px-3 text-emerald-600 dark:text-emerald-400 font-mono text-[11px]">
                          {a.checkIn ? format(new Date(a.checkIn), 'h:mm:ss a') : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right text-gym-muted font-mono text-[11px]">
                          {a.checkOut ? (
                            format(new Date(a.checkOut), 'h:mm:ss a')
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-700 dark:text-emerald-400 text-[10px] font-bold">
                              {t('common.workingOut')}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Freeze History Card */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
              <Snowflake size={16} className="text-cyan-500" />
              <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
                Freeze History ({(member.freezeHistory || []).length})
              </h2>
            </div>

            {(member.freezeHistory || []).length === 0 ? (
              <div className="py-6 text-center text-xs text-gym-dim">
                No freeze periods recorded.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-card">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-gym-surface text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                      <th className="py-2.5 px-3">Frozen</th>
                      <th className="py-2.5 px-3">Unfrozen</th>
                      <th className="py-2.5 px-3">Days Added</th>
                      <th className="py-2.5 px-3">Reason</th>
                      <th className="py-2.5 px-3 text-right">Staff</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gym-border">
                    {(member.freezeHistory || []).map((fh) => (
                      <tr key={fh.id} className="hover:bg-gym-surface/60 transition-colors">
                        <td className="py-2.5 px-3 font-mono text-[11px] text-gym-text">
                          {fh.frozenDateKey || 'Unavailable'}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-gym-text">{fh.unfrozenDateKey}</td>
                        <td className="py-2.5 px-3 font-mono font-bold text-cyan-600 dark:text-cyan-400">
                          +{fh.daysExtended}d
                        </td>
                        <td className="py-2.5 px-3 text-gym-muted text-[11px]">
                          <span>{fh.reason}</span>
                          {fh.requiresFreezeReview && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-[9px] font-bold text-amber-700 dark:text-amber-300 uppercase">
                              Review Needed
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-[10px] text-gym-dim">
                          {fh.frozenBy?.name || 'Unknown'} → {fh.unfrozenBy?.name}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Archive / Restore Audit History */}
          {(member.archiveHistory || []).length > 0 && (
            <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
              <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
                <Archive size={16} className="text-slate-400" />
                <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
                  Archive & Restoration History ({member.archiveHistory.length})
                </h2>
              </div>
              <div className="space-y-2">
                {member.archiveHistory.map((ah) => (
                  <div
                    key={ah.id}
                    className="bg-gym-surface rounded-xl p-3 border border-gym-border text-xs flex items-center justify-between gap-2"
                  >
                    <div>
                      <span className="font-black uppercase text-amber-500 mr-2">{ah.action}</span>
                      <span className="text-gym-text font-medium">{ah.reason}</span>
                    </div>
                    <div className="text-[10px] font-mono text-gym-dim shrink-0">
                      {ah.dateKey} • {ah.by?.name}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Edit Contact Info Modal */}
      {showEditModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl">
            <button
              onClick={() => setShowEditModal(false)}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>
            <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-4 flex items-center gap-2">
              <Edit3 size={16} className="text-amber-500" />
              <span>Edit Member Contact Info</span>
            </h2>
            {lifecycleError && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold">
                {lifecycleError}
              </div>
            )}
            <form onSubmit={handleEditSubmit} className="space-y-3">
              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">Full Name *</label>
                <input
                  type="text"
                  required
                  value={editForm.fullName}
                  onChange={(e) => setEditForm((p) => ({ ...p, fullName: e.target.value }))}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">Phone *</label>
                <input
                  type="tel"
                  required
                  value={editForm.phone}
                  onChange={(e) => setEditForm((p) => ({ ...p, phone: e.target.value }))}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm font-mono text-gym-text"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">Emergency Contact</label>
                <input
                  type="text"
                  value={editForm.emergencyContact}
                  onChange={(e) => setEditForm((p) => ({ ...p, emergencyContact: e.target.value }))}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">Address</label>
                <input
                  type="text"
                  value={editForm.address}
                  onChange={(e) => setEditForm((p) => ({ ...p, address: e.target.value }))}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                />
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowEditModal(false)}
                  className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border text-xs font-bold text-gym-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={lifecycleSubmitting}
                  className="flex-1 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 text-white text-xs font-black disabled:opacity-50"
                >
                  {lifecycleSubmitting ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Freeze / Unfreeze Modal */}
      {showFreezeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl">
            <button
              onClick={() => setShowFreezeModal(false)}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>
            <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-3 flex items-center gap-2">
              {member.isFrozen ? <Play size={16} className="text-cyan-500" /> : <Snowflake size={16} className="text-cyan-500" />}
              <span>
                {member.hasMalformedFreeze
                  ? 'Recover Malformed Freeze'
                  : member.isFrozen
                  ? 'Unfreeze Membership'
                  : 'Freeze Membership'}
              </span>
            </h2>
            {lifecycleError && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold">
                {lifecycleError}
              </div>
            )}
            <form onSubmit={handleFreezeSubmit} className="space-y-3 text-xs">
              {member.isFrozen && member.hasMalformedFreeze ? (
                <>
                  <p className="text-gym-muted leading-relaxed">
                    This legacy freeze record is missing valid freeze dates or metadata. Recovery will clear the frozen status without inventing dates or extending the expiry date, and will flag freeze history for review.
                  </p>
                  <div>
                    <label className="font-bold text-gym-muted block mb-1">Owner Recovery Note *</label>
                    <textarea
                      rows={3}
                      required
                      placeholder="e.g. Cleared corrupt legacy freeze; verified expiry date with member..."
                      value={freezeReason}
                      onChange={(e) => setFreezeReason(e.target.value)}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-xs text-gym-text"
                    />
                  </div>
                </>
              ) : member.isFrozen && member.freezeState ? (
                <>
                  <div className="bg-gym-surface rounded-xl p-3 border border-gym-border space-y-1">
                    <div>Frozen Date: <strong className="font-mono">{member.freezeState.frozenDateKey}</strong></div>
                    <div>Reason: <strong>{member.freezeState.reason}</strong></div>
                    <div>
                      Projected New Expiry:{' '}
                      <strong className="text-emerald-500 font-mono">
                        {(() => {
                          try {
                            const fDay = toLocalStartOfDay(member.freezeState.frozenDateKey);
                            const uDay = toLocalStartOfDay(unfreezeDate);
                            const ext = Math.max(0, differenceInCalendarDays(uDay, fDay));
                            const baseExp = toLocalStartOfDay(member.freezeState.originalExpiryDate || member.expiryDate);
                            return `${format(addDays(baseExp, ext), 'MMM d, yyyy')} (+${ext}d)`;
                          } catch {
                            return '—';
                          }
                        })()}
                      </strong>
                    </div>
                  </div>
                  <div>
                    <label className="font-bold text-gym-muted block mb-1">Unfreeze Date *</label>
                    <input
                      type="date"
                      required
                      value={unfreezeDate}
                      onChange={(e) => setUnfreezeDate(e.target.value)}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                    />
                  </div>
                </>
              ) : (
                <>
                  <p className="text-gym-muted">
                    Freezing blocks gym entry and preserves the original expiry date ({format(parseLocalDate(member.expiryDate), 'MMM d, yyyy')}). On unfreeze, expiry will be extended by the frozen days.
                  </p>
                  <div>
                    <label className="font-bold text-gym-muted block mb-1">Freeze Date *</label>
                    <input
                      type="date"
                      required
                      value={freezeDate}
                      onChange={(e) => setFreezeDate(e.target.value)}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-gym-muted block mb-1">Freeze Reason *</label>
                    <textarea
                      rows={3}
                      required
                      placeholder="e.g. Medical recovery, travel..."
                      value={freezeReason}
                      onChange={(e) => setFreezeReason(e.target.value)}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-xs text-gym-text"
                    />
                  </div>
                </>
              )}
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowFreezeModal(false)}
                  className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border font-bold text-gym-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={lifecycleSubmitting}
                  className="flex-1 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-black disabled:opacity-50"
                >
                  {lifecycleSubmitting
                    ? 'Processing...'
                    : member.hasMalformedFreeze
                    ? 'Confirm Recovery'
                    : member.isFrozen
                    ? 'Confirm Unfreeze'
                    : 'Confirm Freeze'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Owner-Only Archive / Restore Modal */}
      {showArchiveModal && isOwner && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl">
            <button
              onClick={() => setShowArchiveModal(false)}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>
            <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-3 flex items-center gap-2">
              {member.isArchived ? <RotateCcw size={16} className="text-emerald-500" /> : <Archive size={16} className="text-rose-500" />}
              <span>{member.isArchived ? 'Restore Archived Member' : 'Archive Member (Soft Cancel)'}</span>
            </h2>
            {lifecycleError && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold">
                {lifecycleError}
              </div>
            )}
            <form onSubmit={handleArchiveSubmit} className="space-y-3 text-xs">
              <p className="text-gym-muted leading-relaxed">
                {member.isArchived
                  ? 'Restoring returns this member to the active directory with their exact expiry date preserved. Renewal is required if expired.'
                  : 'Soft archiving preserves all payment, debt, and attendance records, blocks check-in, and automatically releases any assigned shoe locker slot.'}
              </p>
              <div>
                <label className="font-bold text-gym-muted block mb-1">
                  {member.isArchived ? 'Restoration Reason *' : 'Cancellation / Archive Reason *'}
                </label>
                <textarea
                  rows={3}
                  required
                  placeholder={member.isArchived ? 'e.g. Member returned to reactivate...' : 'e.g. Relocated / membership cancelled...'}
                  value={archiveReason}
                  onChange={(e) => setArchiveReason(e.target.value)}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-xs text-gym-text"
                />
              </div>
              {!member.isArchived && (
                <label className="flex items-start gap-2 cursor-pointer text-[11px] text-gym-text font-semibold">
                  <input
                    type="checkbox"
                    checked={archiveConfirmed}
                    onChange={(e) => setArchiveConfirmed(e.target.checked)}
                    required
                    className="mt-0.5"
                  />
                  <span>I confirm archiving {member.fullName} ({member.memberId}) and releasing their locker slot.</span>
                </label>
              )}
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowArchiveModal(false)}
                  className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border font-bold text-gym-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={lifecycleSubmitting || (!member.isArchived && !archiveConfirmed)}
                  className={`flex-1 py-2 rounded-xl text-white font-black disabled:opacity-50 ${
                    member.isArchived ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
                  }`}
                >
                  {lifecycleSubmitting ? 'Processing...' : member.isArchived ? 'Confirm Restore' : 'Confirm Archive'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* SMS Modal */}
      {showSmsModal && (
        <SmsModal
          member={member}
          onClose={() => setShowSmsModal(false)}
        />
      )}

      {/* Member Card Preview / Print Modal */}
      {showCardModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full text-center relative shadow-2xl">
            <button
              onClick={() => setShowCardModal(false)}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>

            <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-4">
              {t('profile.qrCard')}
            </h2>

            <div className="flex justify-center mb-5">
              <MemberCard member={member} showActions={true} />
            </div>

            <button
              onClick={() => setShowCardModal(false)}
              className="px-4 py-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text"
            >
              {t('common.close')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}