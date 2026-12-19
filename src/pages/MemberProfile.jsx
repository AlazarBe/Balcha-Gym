import { useEffect, useState, useCallback, useRef, useLayoutEffect } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  getMemberById as getLegacyMemberById,
  getLockerForMember,
} from '../api/client';
import {
  getMemberAttendanceHistory,
  getMemberByIdentifier,
  memberAttendanceHistoryErrorKey,
  getMemberPayments,
  memberPaymentHistoryErrorKey,
} from '../api/memberReadService.js';
import {
  etbToCents,
  formatCentsAsEtb,
  generateIdempotencyKey,
  memberContactErrorKey,
  memberFreezeErrorKey,
  subscribeToMemberPaymentUpdates,
  subscribeToAttendanceUpdates,
  memberRenewalErrorKey,
  freezeMemberServer,
  archiveMemberServer,
  memberArchiveErrorKey,
  subscribeToMemberFreezeUpdates,
  subscribeToMemberArchiveUpdates,
  updateMemberContact,
  renewMemberServer,
  reconcileMemberArchiveServer,
  restoreMemberServer,
  unfreezeMemberServer,
} from '../api/memberMutationService.js';
import { memberReadErrorKey, toMemberPresentation } from '../utils/memberPresentation.js';
import {
  completeRenewalAttempt,
  getRenewalAttemptState,
  subscribeToRenewalAttempt,
  startNewRenewalAttempt as startNewRenewalAttemptInStore,
  updateRenewalAttemptState,
} from '../utils/renewalAttemptStore.js';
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

function ServerMemberReadCard({ member, t, onEditContact, editDisabled = false }) {
  return (
    <section
      aria-label={t('memberRead.serverTitle')}
      className="mb-5 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-5"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-black text-gym-text">{t('memberRead.serverTitle')}</h2>
          <p className="mt-1 text-[11px] text-gym-muted">{t('memberRead.serverDescription')}</p>
        </div>
        <button
          type="button"
          onClick={onEditContact}
          disabled={editDisabled}
          className="inline-flex items-center gap-1.5 rounded-xl border border-gym-border bg-gym-surface px-3 py-1.5 text-xs font-bold text-gym-text hover:bg-gym-hover disabled:opacity-50"
        >
          <Edit3 size={13} className="text-amber-500" />
          {t('memberContact.edit')}
        </button>
        <StatusBadge status={member.status} size="sm" />
      </div>
      <div className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.name')}</div>
          <div className="font-bold text-gym-text">{member.fullName}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.memberId')}</div>
          <div className="font-mono font-bold text-gym-text">{member.memberId}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.phone')}</div>
          <div className="font-mono font-bold text-gym-text">{member.phone}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.plan')}</div>
          <div className="font-bold uppercase text-gym-text">{member.plan}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.joined')}</div>
          <div className="font-bold text-gym-text">{formatLocalDate(member.joinDate, 'MMM d, yyyy')}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.expires')}</div>
          <div className="font-bold text-gym-text">{formatLocalDate(member.expiryDate, 'MMM d, yyyy')}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.emergencyContact')}</div>
          <div className="font-bold text-gym-text">{member.emergencyContact || t('memberRead.notProvided')}</div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase text-gym-dim">{t('memberRead.balanceDue')}</div>
          <div className="font-bold text-gym-text">
            {member.balanceDue === null
              ? t('memberRead.notProvided')
              : `${member.balanceDue.toFixed(2)} ${t('common.currency')}`}
          </div>
        </div>
      </div>
    </section>
  );
}

function MemberContactEditModal({
  visible,
  t,
  error,
  form,
  setForm,
  onSubmit,
  onClose,
  submitting,
}) {
  if (!visible) return null;
  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Edit Member Contact Info"
        className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          disabled={submitting}
          aria-label={t('common.close')}
          className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
        >
          <X size={18} />
        </button>
        <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-4 flex items-center gap-2">
          <Edit3 size={16} className="text-amber-500" />
          <span>Edit Member Contact Info</span>
        </h2>
        {error && (
          <div
            className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold"
            role="alert"
          >
            {t(error)}
          </div>
        )}
        <form onSubmit={onSubmit} className="space-y-3">
          <div>
            <label htmlFor="contact-full-name" className="text-xs font-bold text-gym-muted block mb-1">Full Name *</label>
            <input
              id="contact-full-name"
              type="text"
              required
              value={form.fullName}
              onChange={(e) => setForm((previous) => ({ ...previous, fullName: e.target.value }))}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
            />
          </div>
          <div>
            <label htmlFor="contact-phone" className="text-xs font-bold text-gym-muted block mb-1">Phone *</label>
            <input
              id="contact-phone"
              type="tel"
              required
              value={form.phone}
              onChange={(e) => setForm((previous) => ({ ...previous, phone: e.target.value }))}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm font-mono text-gym-text"
            />
          </div>
          <div>
            <label htmlFor="contact-photo-url" className="text-xs font-bold text-gym-muted block mb-1">
              {t('memberContact.photoUrlLabel')}
            </label>
            <input
              id="contact-photo-url"
              type="text"
              value={form.photoUrl}
              onChange={(e) => setForm((previous) => ({ ...previous, photoUrl: e.target.value }))}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
            />
            <p className="mt-1 text-[10px] text-gym-muted">
              {t('memberContact.photoUrlHelp')}
            </p>
          </div>
          <div>
            <label htmlFor="contact-emergency-contact" className="text-xs font-bold text-gym-muted block mb-1">Emergency Contact</label>
            <input
              id="contact-emergency-contact"
              type="text"
              value={form.emergencyContact}
              onChange={(e) => setForm((previous) => ({ ...previous, emergencyContact: e.target.value }))}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
            />
          </div>
          <div>
            <label htmlFor="contact-address" className="text-xs font-bold text-gym-muted block mb-1">Address</label>
            <input
              id="contact-address"
              type="text"
              value={form.address}
              onChange={(e) => setForm((previous) => ({ ...previous, address: e.target.value }))}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
            />
          </div>
          <div className="flex gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border text-xs font-bold text-gym-text"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="flex-1 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 text-white text-xs font-black disabled:opacity-50"
            >
              {submitting ? t('memberContact.saving') : t('memberContact.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function PaymentHistorySection({ history, loading, onRetry, t }) {
  return (
    <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
      <div className="flex items-center justify-between gap-3 mb-3 border-b border-gym-border pb-2.5">
        <div className="flex items-center gap-2">
          <Receipt size={16} className="text-amber-500" />
          <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
            {t('profile.paymentHistory')}
          </h2>
        </div>
        {history.error && (
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-gym-border px-2.5 py-1 text-[11px] font-bold text-gym-text hover:bg-gym-hover"
          >
            {t('memberPaymentHistory.retry')}
          </button>
        )}
      </div>

      {loading ? (
        <div className="py-8 text-center text-xs text-gym-muted" role="status">
          <RefreshCw size={18} className="animate-spin text-amber-500 mx-auto mb-2" />
          {t('memberPaymentHistory.loading')}
        </div>
      ) : history.error ? (
        <div className="py-6 text-center text-xs text-rose-700 dark:text-rose-300" role="alert">
          {t(history.error)}
        </div>
      ) : history.payments.length === 0 ? (
        <div className="py-8 text-center text-xs text-gym-dim" role="status">
          {t('profile.noPayments')}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-card">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-gym-surface text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                <th className="py-2.5 px-3">{t('common.date')}</th>
                <th className="py-2.5 px-3">{t('common.amount')}</th>
                <th className="py-2.5 px-3">{t('register.paymentMethod')}</th>
                <th className="py-2.5 px-3">{t('common.endDate')}</th>
                <th className="py-2.5 px-3">{t('memberPaymentHistory.type')}</th>
                <th className="py-2.5 px-3 text-right">{t('memberPaymentHistory.balanceDue')}</th>
                <th className="py-2.5 px-3 text-right">{t('memberPaymentHistory.priorDebt')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gym-border">
              {history.payments.map((payment) => (
                <tr key={payment.id} className="hover:bg-gym-surface/60 transition-colors">
                  <td className="py-2.5 px-3 text-gym-text font-mono text-[11px]">
                    {formatLocalDate(payment.createdAt, 'MMM d, yyyy', '—')}
                  </td>
                  <td className="py-2.5 px-3 font-mono font-bold text-emerald-600 dark:text-emerald-400">
                    {formatCentsAsEtb(payment.amountCents)} {t('common.currency')}
                  </td>
                  <td className="py-2.5 px-3 text-gym-muted capitalize">
                    {payment.method.replace('_', ' ')}
                  </td>
                  <td className="py-2.5 px-3 text-gym-text font-medium">
                    {formatLocalDate(payment.coversUntil, 'MMM d, yyyy', '—')}
                  </td>
                  <td className="py-2.5 px-3 text-gym-muted">
                    {payment.isInstallment
                      ? t('memberPaymentHistory.installment')
                      : payment.isPartial
                        ? t('memberPaymentHistory.partial')
                        : t('memberPaymentHistory.full')}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono font-bold text-[11px]">
                    {payment.balanceDueCents > 0
                      ? `${formatCentsAsEtb(payment.balanceDueCents)} ${t('common.currency')}`
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono text-[11px]">
                    {payment.priorUnpaidPreservedCents > 0
                      ? `${formatCentsAsEtb(payment.priorUnpaidPreservedCents)} ${t('common.currency')}`
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const ATTENDANCE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  timeZone: 'Africa/Addis_Ababa',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});

function formatAttendanceTime(timestamp) {
  return ATTENDANCE_TIME_FORMATTER.format(new Date(timestamp));
}

function AttendanceHistorySection({ history, loading, onRetry, t }) {
  return (
    <section
      aria-label={t('profile.attendanceHistory')}
      className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm"
    >
      <div className="flex items-center justify-between gap-3 mb-3 border-b border-gym-border pb-2.5">
        <div className="flex items-center gap-2">
          <History size={16} className="text-cyan-500" />
          <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
            {t('profile.attendanceHistory')}
          </h2>
        </div>
        {history.error && (
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-gym-border px-2.5 py-1 text-[11px] font-bold text-gym-text hover:bg-gym-hover"
          >
            {t('memberAttendanceHistory.retry')}
          </button>
        )}
      </div>

      {loading ? (
        <div className="py-8 text-center text-xs text-gym-muted" role="status">
          <RefreshCw size={18} className="animate-spin text-cyan-500 mx-auto mb-2" />
          {t('memberAttendanceHistory.loading')}
        </div>
      ) : history.error ? (
        <div className="py-6 text-center text-xs text-rose-700 dark:text-rose-300" role="alert">
          {t(history.error)}
        </div>
      ) : history.records.length === 0 ? (
        <div className="py-8 text-center text-xs text-gym-dim" role="status">
          {t('profile.noAttendance')}
        </div>
      ) : (
        <>
          <p className="mb-2 text-right text-[10px] text-gym-muted">
            {t('memberAttendanceHistory.addisTime')}
          </p>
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
                {history.records.map((record) => (
                  <tr key={record._id} className="hover:bg-gym-surface/60 transition-colors">
                    <td className="py-2.5 px-3 font-mono font-bold text-gym-text text-[11px]">
                      {record.visitDate}
                    </td>
                    <td className="py-2.5 px-3 text-emerald-600 dark:text-emerald-400 font-mono text-[11px]">
                      {formatAttendanceTime(record.checkInAt)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-gym-muted font-mono text-[11px]">
                      {record.checkOutAt ? (
                        formatAttendanceTime(record.checkOutAt)
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-700 dark:text-emerald-400 text-[10px] font-bold">
                          {t('common.workingOut')}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function getStaffIdentity(staff) {
  return staff?.id || staff?.phone || staff?.name || null;
}

export default function MemberProfile() {
  const { t } = useTranslation();
  const { id } = useParams();
  const { user, isOwner } = useAuth();
  const staffIdentity = getStaffIdentity(user);
  const initialRenewalState = getRenewalAttemptState(id, staffIdentity);
  const initialRenewalMatches = (
    initialRenewalState.memberId === id
    && initialRenewalState.staffIdentity === staffIdentity
  );
  const [renewalAttempt, setRenewalAttempt] = useState(initialRenewalState);
  const [member, setMember] = useState(null);
  const [serverMember, setServerMember] = useState(null);
  const serverMemberRef = useRef(null);
  const [memberReadLoadedKey, setMemberReadLoadedKey] = useState(null);
  const [memberReadError, setMemberReadError] = useState(null);
  const [legacyMemberWarning, setLegacyMemberWarning] = useState(null);
  const [paymentHistoryReloadNonce, setPaymentHistoryReloadNonce] = useState(0);
  const [paymentHistoryState, setPaymentHistoryState] = useState({
    requestKey: null,
    payments: [],
    error: null,
  });
  const paymentHistoryGenerationRef = useRef(0);
  const paymentHistoryFreshReadRef = useRef(true);
  const paymentHistoryMemberIdRef = useRef(id);
  const [attendanceHistoryReloadNonce, setAttendanceHistoryReloadNonce] = useState(0);
  const [attendanceHistoryState, setAttendanceHistoryState] = useState({
    requestKey: null,
    records: [],
    error: null,
  });
  const attendanceHistoryGenerationRef = useRef(0);
  const attendanceHistoryFreshReadRef = useRef(true);
  const attendanceHistoryMemberIdRef = useRef(id);
  const [selectedPlan, setSelectedPlan] = useState(() => {
    return initialRenewalMatches && initialRenewalState.payload
      ? initialRenewalState.payload.plan
      : 'monthly';
  });
  const [amount, setAmount] = useState(() => {
    return initialRenewalMatches && initialRenewalState.payload
      ? formatCentsAsEtb(initialRenewalState.payload.amountCents)
      : '';
  });
  const [method, setMethod] = useState(() => {
    return initialRenewalMatches && initialRenewalState.payload
      ? initialRenewalState.payload.method
      : 'cash';
  });
  const [error, setError] = useState(null);
  const [successMsg, setSuccessMsg] = useState(
    initialRenewalMatches ? initialRenewalState.result : null,
  );
  const [submitting, setSubmitting] = useState(false);
  const renewalSubmissionRef = useRef({ generation: 0, inFlight: false });
  const [showCardModal, setShowCardModal] = useState(false);
  const [showSmsModal, setShowSmsModal] = useState(false);
  const [lockerInfo, setLockerInfo] = useState(null);
  const currentRenewalMatches = (
    renewalAttempt.memberId === id
    && renewalAttempt.staffIdentity === staffIdentity
  );
  const completedRenewal = currentRenewalMatches ? renewalAttempt.completed : null;
  const renewalLocked = submitting || Boolean(completedRenewal);
  const renewalDetailsLocked = renewalLocked || Boolean(
    currentRenewalMatches
    && renewalAttempt.attempt
    && !renewalAttempt.canStartNewAttempt,
  );

  // Phase 2 Lifecycle Modals State
  const [lifecycleErrorState, setLifecycleErrorState] = useState({ memberId: id, message: null });
  const [lifecycleSuccessState, setLifecycleSuccessState] = useState({ memberId: id, message: null });
  const [freezeSubmission, setFreezeSubmission] = useState({ memberId: null, submitting: false });
  const freezeSubmissionRef = useRef({ generation: 0, inFlight: false });
  const [archiveSubmission, setArchiveSubmission] = useState({
    memberId: null,
    submitting: false,
  });
  const archiveSubmissionRef = useRef({ generation: 0, inFlight: false });
  if (freezeSubmission.memberId !== id && freezeSubmission.submitting) {
    setFreezeSubmission({ memberId: id, submitting: false });
  }
  const freezeSubmitting = freezeSubmission.memberId === id && freezeSubmission.submitting;
  if (archiveSubmission.memberId !== id && archiveSubmission.submitting) {
    setArchiveSubmission({ memberId: id, submitting: false });
  }
  const archiveSubmitting = (
    archiveSubmission.memberId === id && archiveSubmission.submitting
  );

  const [contactEditorMemberId, setContactEditorMemberId] = useState(id);
  const [editModalMemberId, setEditModalMemberId] = useState(null);
  const [editForm, setEditForm] = useState({
    fullName: '',
    phone: '',
    photoUrl: '',
    emergencyContact: '',
    address: '',
  });
  const [contactSubmission, setContactSubmission] = useState({
    memberId: null,
    submitting: false,
  });
  const contactSubmitting = contactSubmission.memberId === id && contactSubmission.submitting;
  const contactSubmissionRef = useRef({ generation: 0, inFlight: false });
  if (contactEditorMemberId !== id) {
    setContactEditorMemberId(id);
    setEditModalMemberId(null);
    setContactSubmission({ memberId: id, submitting: false });
    setLifecycleErrorState({ memberId: id, message: null });
    setLifecycleSuccessState({ memberId: id, message: null });
  }
  const lifecycleError = (
    contactEditorMemberId === id && lifecycleErrorState.memberId === id
      ? lifecycleErrorState.message
      : null
  );
  const lifecycleSuccess = (
    contactEditorMemberId === id && lifecycleSuccessState.memberId === id
      ? lifecycleSuccessState.message
      : null
  );
  function setLifecycleError(message, targetMemberId = id) {
    setLifecycleErrorState({ memberId: targetMemberId, message });
  }
  function setLifecycleSuccess(message, targetMemberId = id) {
    setLifecycleSuccessState({ memberId: targetMemberId, message });
  }
  const commitServerMember = useCallback((nextMember) => {
    serverMemberRef.current = nextMember;
    setServerMember(nextMember);
  }, []);
  const applyConfirmedFreezeMember = useCallback((updatedMember) => {
    const latestMember = serverMemberRef.current;
    if (
      !latestMember
      || latestMember.memberId !== updatedMember.memberId
      || latestMember.memberVersion > updatedMember.memberVersion
    ) {
      return false;
    }
    const updatedPresentation = toMemberPresentation(updatedMember);
    commitServerMember(updatedPresentation);
    setMember((current) => (
      current?.memberId === updatedMember.memberId
        ? {
            ...current,
            expiryDate: updatedPresentation.expiryDate,
            status: updatedPresentation.status,
            daysLeft: updatedPresentation.daysLeft,
            isFrozen: updatedMember.isFrozen,
            freezeState: updatedMember.freezeState,
            freezeHistory: updatedMember.freezeHistory,
            hasMalformedFreeze: updatedMember.hasMalformedFreeze,
            malformedFreezeReason: updatedMember.malformedFreezeReason,
            needsFreezeHistoryReview: updatedMember.needsFreezeHistoryReview,
            freezeHistoryReviewReason: updatedMember.freezeHistoryReviewReason,
          }
        : current
    ));
    return true;
  }, [commitServerMember]);
  const applyConfirmedArchiveMember = useCallback((updatedMember) => {
    const latestMember = serverMemberRef.current;
    if (
      !latestMember
      || latestMember.memberId !== updatedMember.memberId
      || latestMember.memberVersion > updatedMember.memberVersion
    ) {
      return false;
    }
    if (latestMember.memberVersion === updatedMember.memberVersion) {
      return latestMember.isArchived === updatedMember.isArchived
        && latestMember.archiveDateKey === updatedMember.archiveDateKey
        && latestMember.archiveReason === updatedMember.archiveReason;
    }
    const updatedPresentation = toMemberPresentation(updatedMember);
    commitServerMember(updatedPresentation);
    setMember((current) => (
      current?.memberId === updatedMember.memberId
        ? {
            ...current,
            isArchived: updatedMember.isArchived,
            archivedAt: updatedMember.archivedAt,
            archiveDateKey: updatedMember.archiveDateKey,
            archiveReason: updatedMember.archiveReason,
            archivedBy: updatedMember.archivedBy,
            archiveHistory: updatedMember.archiveHistory,
            expiryDate: updatedMember.expiryDate,
          }
        : current
    ));
    return true;
  }, [commitServerMember]);
  const showEditModal = editModalMemberId === id && contactEditorMemberId === id;

  const [freezeModalState, setFreezeModalState] = useState({ memberId: id, visible: false });
  const showFreezeModal = freezeModalState.memberId === id && freezeModalState.visible;
  if (freezeModalState.memberId !== id) {
    setFreezeModalState({ memberId: id, visible: false });
  }
  const [freezeReason, setFreezeReason] = useState('');
  const [freezeDate, setFreezeDate] = useState(toLocalDateKey());
  const [unfreezeDate, setUnfreezeDate] = useState(toLocalDateKey());

  const [archiveModalState, setArchiveModalState] = useState({
    memberId: id,
    visible: false,
  });
  const showArchiveModal = (
    archiveModalState.memberId === id && archiveModalState.visible
  );
  const [archiveReason, setArchiveReason] = useState('');
  const [archiveConfirmed, setArchiveConfirmed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const memberReadKey = `${id}:${reloadNonce}`;
  const memberReadLoading = memberReadLoadedKey !== memberReadKey;
  const paymentHistoryRequestKey = `${id}:${paymentHistoryReloadNonce}`;
  const paymentHistoryLoading = paymentHistoryState.requestKey !== paymentHistoryRequestKey;
  const attendanceHistoryRequestKey = `${id}:${attendanceHistoryReloadNonce}`;
  const attendanceHistoryLoading = (
    attendanceHistoryState.requestKey !== attendanceHistoryRequestKey
  );
  const paymentHistory = {
    payments: paymentHistoryLoading ? [] : paymentHistoryState.payments,
    error: paymentHistoryLoading ? null : paymentHistoryState.error,
  };
  const attendanceHistory = {
    records: attendanceHistoryLoading ? [] : attendanceHistoryState.records,
    error: attendanceHistoryLoading ? null : attendanceHistoryState.error,
  };
  const retryPaymentHistory = () => {
    paymentHistoryFreshReadRef.current = true;
    setPaymentHistoryReloadNonce((nonce) => nonce + 1);
  };
  const retryAttendanceHistory = () => {
    attendanceHistoryFreshReadRef.current = true;
    setAttendanceHistoryReloadNonce((nonce) => nonce + 1);
  };

  useLayoutEffect(() => {
    const submission = contactSubmissionRef.current;
    submission.generation += 1;
    submission.inFlight = false;
    return () => {
      submission.generation += 1;
      submission.inFlight = false;
    };
  }, [id]);

  useLayoutEffect(() => {
    const submission = freezeSubmissionRef.current;
    submission.generation += 1;
    submission.inFlight = false;
    return () => {
      submission.generation += 1;
      submission.inFlight = false;
    };
  }, [id]);

  useLayoutEffect(() => {
    const submission = archiveSubmissionRef.current;
    submission.generation += 1;
    submission.inFlight = false;
    return () => {
      submission.generation += 1;
      submission.inFlight = false;
    };
  }, [id]);

  useEffect(() => subscribeToMemberFreezeUpdates((updatedMember) => {
    if (
      memberReadLoadedKey !== memberReadKey
      || serverMember?.memberId !== updatedMember.memberId
    ) {
      return;
    }
    if (!applyConfirmedFreezeMember(updatedMember)) return;
    setFreezeModalState({ memberId: id, visible: false });
    setLifecycleSuccessState({
      memberId: id,
      message: updatedMember.isFrozen ? 'memberFreeze.frozen' : 'memberFreeze.unfrozen',
    });
  }), [
    id,
    memberReadKey,
    memberReadLoadedKey,
    serverMember?.memberId,
    applyConfirmedFreezeMember,
  ]);

  useEffect(() => subscribeToMemberArchiveUpdates((updatedMember) => {
    if (
      memberReadLoadedKey !== memberReadKey
      || id !== updatedMember.memberId
      || serverMember?.memberId !== updatedMember.memberId
    ) {
      return;
    }
    applyConfirmedArchiveMember(updatedMember);
  }), [
    id,
    memberReadKey,
    memberReadLoadedKey,
    serverMember?.memberId,
    applyConfirmedArchiveMember,
  ]);

  useLayoutEffect(() => {
    const submission = renewalSubmissionRef.current;
    const releasePendingAttempt = () => {
      const current = getRenewalAttemptState(id, staffIdentity);
      submission.generation = Math.max(submission.generation, current.generation) + 1;
      submission.inFlight = false;
      if (!current.attempt && !current.completed) return;
      updateRenewalAttemptState((current) => {
        if (current.memberId !== id) return current;
        return {
          ...current,
          submitting: false,
          error: current.submitting
            ? 'memberRenewal.errors.uncertain'
            : current.error,
          generation: submission.generation,
        };
      }, { memberId: id, staffIdentity });
    };
    releasePendingAttempt();
    return () => {
      releasePendingAttempt();
    };
  }, [id, staffIdentity]);

  function getDefaultRenewalAmount(m, plan) {
    if (plan !== 'yearly') return PLAN_PRICES[plan];
    const ctx = getRenewalContext({ member: m, targetPlan: plan, today: new Date() });
    if (ctx.isInstallment && ctx.currentBalanceDue > 0) {
      return ctx.currentBalanceDue;
    }
    return 4000;
  }

  const refreshMemberData = useCallback(async () => {
    const serverRecord = toMemberPresentation(await getMemberByIdentifier(id));
    let m = null;
    let legacyWarning = null;
    try {
      m = await getLegacyMemberById(id);
    } catch {
      legacyWarning = 'memberRead.legacyMemberUnavailable';
    }

    let locker = null;
    if (m) {
      try {
        locker = getLockerForMember(m._id);
      } catch {
        legacyWarning = 'memberRead.legacySupplementaryUnavailable';
      }
    }
    return { m, serverRecord, locker, legacyWarning };
  }, [id]);

  useEffect(() => {
    let active = true;
    refreshMemberData()
      .then(({ m, serverRecord, locker, legacyWarning }) => {
        if (!active) return;
        setMemberReadError(null);
        setMember(m);
        commitServerMember(serverRecord);
        setLegacyMemberWarning(legacyWarning);
        if (m) {
          setSelectedPlan(m.plan);
          const renewalState = getRenewalAttemptState(id, staffIdentity);
          if (
            renewalState.memberId === id
            && renewalState.staffIdentity === staffIdentity
            && renewalState.payload
          ) {
            setSelectedPlan(renewalState.payload.plan);
            setAmount(formatCentsAsEtb(renewalState.payload.amountCents));
          } else {
            setAmount(getDefaultRenewalAmount(m, m.plan));
          }
        }
        setLockerInfo(locker);
      })
      .catch((err) => {
        if (active) {
          setMember(null);
          commitServerMember(null);
          setMemberReadError(memberReadErrorKey(err));
        }
      })
      .finally(() => {
        if (active) setMemberReadLoadedKey(memberReadKey);
      });
    return () => {
      active = false;
    };
  }, [refreshMemberData, memberReadKey, id, staffIdentity, commitServerMember]);

  useEffect(() => {
    let active = true;
    const generation = ++paymentHistoryGenerationRef.current;
    const fresh = (
      paymentHistoryFreshReadRef.current
      || paymentHistoryMemberIdRef.current !== id
    );
    paymentHistoryFreshReadRef.current = false;
    paymentHistoryMemberIdRef.current = id;
    getMemberPayments(id, { fresh })
      .then(({ member: paymentMember, payments: confirmedPayments }) => {
        if (
          !active
          || generation !== paymentHistoryGenerationRef.current
          || paymentMember.memberId !== id
        ) return;
        setPaymentHistoryState({
          requestKey: paymentHistoryRequestKey,
          payments: confirmedPayments,
          error: null,
        });
      })
      .catch((error) => {
        if (!active || generation !== paymentHistoryGenerationRef.current) return;
        setPaymentHistoryState({
          requestKey: paymentHistoryRequestKey,
          payments: [],
          error: memberPaymentHistoryErrorKey(error),
        });
      });
    return () => {
      active = false;
      if (paymentHistoryGenerationRef.current === generation) {
        paymentHistoryGenerationRef.current += 1;
      }
    };
  }, [id, paymentHistoryRequestKey]);

  useEffect(() => {
    let active = true;
    const generation = ++attendanceHistoryGenerationRef.current;
    const fresh = (
      attendanceHistoryFreshReadRef.current
      || attendanceHistoryMemberIdRef.current !== id
    );
    attendanceHistoryFreshReadRef.current = false;
    attendanceHistoryMemberIdRef.current = id;
    getMemberAttendanceHistory(id, { fresh })
      .then((records) => {
        if (!active || generation !== attendanceHistoryGenerationRef.current) return;
        setAttendanceHistoryState({
          requestKey: attendanceHistoryRequestKey,
          records,
          error: null,
        });
      })
      .catch((error) => {
        if (!active || generation !== attendanceHistoryGenerationRef.current) return;
        setAttendanceHistoryState({
          requestKey: attendanceHistoryRequestKey,
          records: [],
          error: memberAttendanceHistoryErrorKey(error),
        });
      });
    return () => {
      active = false;
      if (attendanceHistoryGenerationRef.current === generation) {
        attendanceHistoryGenerationRef.current += 1;
      }
    };
  }, [id, attendanceHistoryRequestKey]);

  useEffect(() => subscribeToMemberPaymentUpdates((memberId) => {
    if (memberId === id) {
      paymentHistoryFreshReadRef.current = true;
      setPaymentHistoryReloadNonce((nonce) => nonce + 1);
    }
  }), [id]);

  useEffect(() => subscribeToAttendanceUpdates(() => {
    attendanceHistoryFreshReadRef.current = true;
    setAttendanceHistoryReloadNonce((nonce) => nonce + 1);
  }), []);

  useEffect(() => {
    return subscribeToStorageKeys(
      ['balcha_gym_members', 'balcha_gym_lockers'],
      () => {
        setReloadNonce((n) => n + 1);
      }
    );
  }, []);

  useEffect(() => {
    const syncRenewalState = () => {
      const nextState = getRenewalAttemptState(id, staffIdentity);
      setRenewalAttempt(nextState);
      if (nextState.memberId !== id || nextState.staffIdentity !== staffIdentity) {
        setSuccessMsg(null);
        setError(null);
        setSubmitting(false);
        renewalSubmissionRef.current.inFlight = false;
        return;
      }
      if (nextState.payload) {
        setSelectedPlan(nextState.payload.plan);
        setAmount(formatCentsAsEtb(nextState.payload.amountCents));
        setMethod(nextState.payload.method);
      }
      setSubmitting(nextState.submitting);
      renewalSubmissionRef.current.inFlight = nextState.submitting;
      if (nextState.error) setError(nextState.error);
      else if (!nextState.completed) setError(null);
      setSuccessMsg(nextState.result || null);
    };
    syncRenewalState();
    return subscribeToRenewalAttempt(syncRenewalState);
  }, [id, staffIdentity]);

  function markRenewalPayloadEdited() {
    const current = getRenewalAttemptState(id, staffIdentity);
    if (current.attempt) {
      updateRenewalAttemptState({
        newAttemptRequired: true,
        conflictLocked: true,
        error: 'memberRenewal.errors.newAttemptRequired',
      }, { memberId: id, staffIdentity });
    }
  }

  function startNewRenewalAttempt() {
    if (!startNewRenewalAttemptInStore({ memberId: id, staffIdentity })) return;
    renewalSubmissionRef.current.inFlight = false;
    setSubmitting(false);
    setError(null);
    setSuccessMsg(null);
  }

  function handlePlanSelect(newPlan) {
    setSelectedPlan(newPlan);
    if (member) {
      const nextAmount = getDefaultRenewalAmount(member, newPlan);
      setAmount(nextAmount);
      markRenewalPayloadEdited(newPlan, nextAmount, method);
    } else {
      const nextAmount = newPlan === 'yearly' ? 4000 : PLAN_PRICES[newPlan];
      setAmount(nextAmount);
      markRenewalPayloadEdited(newPlan, nextAmount, method);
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

  function openEditModal() {
    if (contactSubmissionRef.current.inFlight || contactSubmitting) return;
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setEditForm({
      fullName: serverMember.fullName || '',
      phone: serverMember.phone || '',
      photoUrl: serverMember.photoUrl || '',
      emergencyContact: serverMember.emergencyContact || '',
      address: serverMember.address || '',
    });
    setEditModalMemberId(id);
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    if (contactSubmissionRef.current.inFlight) return;
    const generation = ++contactSubmissionRef.current.generation;
    const requestedProfileId = id;
    const expectedMemberId = serverMember.memberId;
    contactSubmissionRef.current.inFlight = true;
    setContactSubmission({ memberId: requestedProfileId, submitting: true });
    setLifecycleError(null, requestedProfileId);
    setLifecycleSuccess(null, requestedProfileId);
    try {
      const updatedMember = await updateMemberContact(requestedProfileId, {
        fullName: editForm.fullName,
        phone: editForm.phone,
        photoUrl: editForm.photoUrl.trim() ? editForm.photoUrl : null,
        address: editForm.address,
        emergencyContact: editForm.emergencyContact,
      });
      if (generation !== contactSubmissionRef.current.generation) return;
      if (updatedMember.memberId !== expectedMemberId) {
        setLifecycleError('memberContact.errors.generic', requestedProfileId);
        return;
      }
      commitServerMember(toMemberPresentation(updatedMember));
      setEditModalMemberId(null);
      setLifecycleSuccess('memberContact.saved', requestedProfileId);
    } catch (err) {
      if (
        generation === contactSubmissionRef.current.generation
      ) {
        setLifecycleError(memberContactErrorKey(err), requestedProfileId);
      }
    } finally {
      if (generation === contactSubmissionRef.current.generation) {
        contactSubmissionRef.current.inFlight = false;
        setContactSubmission({ memberId: requestedProfileId, submitting: false });
      }
    }
  }

  function openFreezeModal() {
    if (freezeSubmissionRef.current.inFlight) return;
    setLifecycleError(null);
    setFreezeReason('');
    setFreezeDate(toLocalDateKey());
    setUnfreezeDate(toLocalDateKey());
    setFreezeModalState({ memberId: id, visible: true });
  }

  async function handleFreezeSubmit(e) {
    e.preventDefault();
    if (freezeSubmissionRef.current.inFlight) return;
    if (!serverMember?.memberId) {
      setLifecycleError('memberFreeze.errors.generic');
      return;
    }
    if (serverMember.hasMalformedFreeze) {
      setLifecycleError('memberFreeze.recoveryUnavailable');
      return;
    }

    const generation = ++freezeSubmissionRef.current.generation;
    const requestedProfileId = id;
    const expectedMemberId = serverMember.memberId;
    const wasFrozen = serverMember.isFrozen;
    freezeSubmissionRef.current.inFlight = true;
    setFreezeSubmission({ memberId: requestedProfileId, submitting: true });
    setLifecycleError(null, requestedProfileId);
    setLifecycleSuccess(null, requestedProfileId);
    try {
      const updatedMember = wasFrozen
        ? await unfreezeMemberServer(expectedMemberId, { date: unfreezeDate })
        : await freezeMemberServer(expectedMemberId, { reason: freezeReason, date: freezeDate });
      if (generation !== freezeSubmissionRef.current.generation) return;
      if (updatedMember.memberId !== expectedMemberId) {
        setLifecycleError('memberFreeze.errors.generic', requestedProfileId);
        return;
      }

      if (!applyConfirmedFreezeMember(updatedMember)) {
        setLifecycleError('memberFreeze.errors.conflict', requestedProfileId);
        return;
      }
      setFreezeModalState({ memberId: requestedProfileId, visible: false });
      setLifecycleSuccess(
        wasFrozen ? 'memberFreeze.unfrozen' : 'memberFreeze.frozen',
        requestedProfileId,
      );
    } catch (err) {
      if (generation === freezeSubmissionRef.current.generation) {
        setLifecycleError(memberFreezeErrorKey(err), requestedProfileId);
      }
    } finally {
      if (generation === freezeSubmissionRef.current.generation) {
        freezeSubmissionRef.current.inFlight = false;
        setFreezeSubmission({ memberId: requestedProfileId, submitting: false });
      }
    }
  }

  function openArchiveModal() {
    if (archiveSubmissionRef.current.inFlight || !serverMember?.memberId) return;
    setLifecycleError(null);
    setArchiveReason('');
    setArchiveConfirmed(false);
    setArchiveModalState({ memberId: id, visible: true });
  }

  async function handleArchiveSubmit(e) {
    e.preventDefault();
    if (archiveSubmissionRef.current.inFlight) return;
    if (!isOwner || !serverMember?.memberId) {
      setLifecycleError('memberArchive.errors.generic');
      return;
    }

    const generation = ++archiveSubmissionRef.current.generation;
    const requestedProfileId = id;
    const expectedMemberId = serverMember.memberId;
    const previousMember = serverMember;
    const operation = serverMember.isArchived ? 'restore' : 'archive';
    archiveSubmissionRef.current.inFlight = true;
    setArchiveSubmission({ memberId: requestedProfileId, submitting: true });
    setLifecycleError(null);
    setLifecycleSuccess(null);
    try {
      const updatedMember = operation === 'restore'
        ? await restoreMemberServer(expectedMemberId, previousMember)
        : await archiveMemberServer(expectedMemberId, {
            reason: archiveReason,
            previousMember,
          });
      if (generation !== archiveSubmissionRef.current.generation) return;
      if (updatedMember.memberId !== expectedMemberId) {
        setLifecycleError('memberArchive.errors.generic', requestedProfileId);
        return;
      }
      if (!applyConfirmedArchiveMember(updatedMember)) {
        setLifecycleError('memberArchive.errors.conflict', requestedProfileId);
        return;
      }
      setArchiveModalState({ memberId: requestedProfileId, visible: false });
      setLifecycleSuccess(
        operation === 'restore' ? 'memberArchive.restored' : 'memberArchive.archived',
        requestedProfileId,
      );
    } catch (err) {
      if (generation !== archiveSubmissionRef.current.generation) return;
      let reconciliationError = null;
      try {
        const reconciledMember = await reconcileMemberArchiveServer(expectedMemberId, {
          operation,
          previousMember,
          reason: archiveReason,
        });
        if (reconciledMember && applyConfirmedArchiveMember(reconciledMember)) {
          setArchiveModalState({ memberId: requestedProfileId, visible: false });
          setLifecycleSuccess(
            operation === 'restore' ? 'memberArchive.restored' : 'memberArchive.archived',
            requestedProfileId,
          );
          return;
        }
      } catch (readError) {
        reconciliationError = readError;
      }
      setLifecycleError(
        memberArchiveErrorKey(reconciliationError || err),
        requestedProfileId,
      );
    } finally {
      if (generation === archiveSubmissionRef.current.generation) {
        archiveSubmissionRef.current.inFlight = false;
        setArchiveSubmission({ memberId: requestedProfileId, submitting: false });
      }
    }
  }

  async function handleRenew(e) {
    e.preventDefault();
    if (renewalSubmissionRef.current.inFlight) return;
    if (!serverMember?.memberId) {
      setError('Member renewal is unavailable until the server record loads.');
      return;
    }

    let amountCents;
    try {
      amountCents = etbToCents(String(amount));
    } catch (err) {
      setError(memberRenewalErrorKey(err));
      return;
    }

    const payload = {
      plan: selectedPlan,
      amountCents,
      method,
    };
    const payloadSignature = JSON.stringify(payload);
    const storedState = getRenewalAttemptState(id, staffIdentity);
    const current = storedState;
    if (current?.completed) {
      setError('memberRenewal.errors.newAttemptRequired');
      return;
    }
    if (current?.submitting) return;
    if (current?.attempt && current.payloadSignature !== payloadSignature) {
      setError('memberRenewal.errors.newAttemptRequired');
      return;
    }

    const previousMemberSnapshot = (
      current
      && current.payloadSignature === payloadSignature
      && current.previousMemberSnapshot
    ) || {
      memberId: serverMember.memberId,
      plan: serverMember.plan,
      expiryDate: serverMember.expiryDate,
      balanceDueCents: serverMember.balanceDueCents,
      historicalUnpaidDebtCents: serverMember.historicalUnpaidDebtCents,
    };

    let idempotencyKey;
    if (
      current
      && current.payloadSignature === payloadSignature
      && current.attempt?.idempotencyKey
    ) {
      idempotencyKey = current.attempt.idempotencyKey;
    } else {
      try {
        idempotencyKey = generateIdempotencyKey();
      } catch (err) {
        setError(memberRenewalErrorKey(err));
        return;
      }
    }

    const generation = storedState.generation + 1;
    renewalSubmissionRef.current.generation = generation;
    const requestedProfileId = id;
    const expectedMemberId = serverMember.memberId;
    renewalSubmissionRef.current.inFlight = true;
    updateRenewalAttemptState({
      memberId: requestedProfileId,
      staffIdentity,
      payload,
      payloadSignature,
      previousMemberSnapshot: Object.freeze(previousMemberSnapshot),
      attempt: { idempotencyKey, payloadSignature, conflictLocked: false },
      completed: null,
      conflictLocked: false,
      newAttemptRequired: false,
      canStartNewAttempt: false,
      submitting: true,
      error: null,
      result: null,
      generation,
    }, { memberId: id, staffIdentity });
    setSubmitting(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const result = await renewMemberServer(expectedMemberId, payload, {
        idempotencyKey,
        previousMember: previousMemberSnapshot,
      });
      if (
        generation !== renewalSubmissionRef.current.generation
        || getRenewalAttemptState(id, staffIdentity).generation !== generation
      ) return;
      if (result.member.memberId !== expectedMemberId) {
        setError('memberRenewal.errors.validation');
        return;
      }
      const completed = completeRenewalAttempt({
        memberId: requestedProfileId,
        staffIdentity,
        generation,
        idempotencyKey,
        payloadSignature,
        result: `Payment confirmed by the server. Membership renewed under ${result.member.plan.toUpperCase()} plan until ${formatLocalDate(
          result.member.expiryDate,
          'MMM d, yyyy'
        )}`,
      });
      if (!completed) return;
      const renewedPresentation = toMemberPresentation(result.member);
      commitServerMember(renewedPresentation);
      const resultMessage = getRenewalAttemptState(id, staffIdentity).result;
      setSuccessMsg(resultMessage);
    } catch (err) {
      if (
        generation !== renewalSubmissionRef.current.generation
        || getRenewalAttemptState(id, staffIdentity).generation !== generation
      ) return;
      const errorKey = memberRenewalErrorKey(err);
      setError(errorKey);
      updateRenewalAttemptState({
        conflictLocked: err?.code === 'IDEMPOTENCY_CONFLICT',
        newAttemptRequired: err?.code === 'IDEMPOTENCY_CONFLICT',
        canStartNewAttempt: Number.isInteger(err?.status)
          && err.status >= 400
          && err.status < 500,
        submitting: false,
        error: errorKey,
      }, { memberId: id, staffIdentity });
    } finally {
      if (generation === renewalSubmissionRef.current.generation) {
        renewalSubmissionRef.current.inFlight = false;
        setSubmitting(false);
        updateRenewalAttemptState((current) => (
          current.memberId === requestedProfileId
            && current.staffIdentity === staffIdentity
            ? { ...current, submitting: false }
            : current
        ), { memberId: requestedProfileId, staffIdentity });
      }
    }
  }

  const contactEditor = (
    <MemberContactEditModal
      visible={showEditModal}
      t={t}
      error={lifecycleError}
      form={editForm}
      setForm={(update) => {
        if (!contactSubmissionRef.current.inFlight) {
          setEditForm(update);
        }
      }}
      onSubmit={handleEditSubmit}
      onClose={() => {
        if (!contactSubmissionRef.current.inFlight) {
          setEditModalMemberId(null);
        }
      }}
      submitting={contactSubmitting}
    />
  );

  const lifecycleSuccessBanner = lifecycleSuccess ? (
    <div className="bg-emerald-500/15 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 rounded-xl p-3 mb-5 text-xs font-bold flex items-center gap-2">
      <CheckCircle2 size={16} className="shrink-0" />
      <span>{t(lifecycleSuccess)}</span>
    </div>
  ) : null;

  const archiveModal = showArchiveModal && isOwner ? (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl">
        <button
          type="button"
          onClick={() => setArchiveModalState({ memberId: id, visible: false })}
          disabled={archiveSubmitting}
          className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface disabled:opacity-50"
        >
          <X size={18} />
        </button>
        <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-3 flex items-center gap-2">
          {serverMember?.isArchived
            ? <RotateCcw size={16} className="text-emerald-500" />
            : <Archive size={16} className="text-rose-500" />}
          <span>{serverMember?.isArchived ? 'Restore Archived Member' : 'Archive Member (Soft Cancel)'}</span>
        </h2>
        {lifecycleError && (
          <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold" role="alert">
            {t(lifecycleError)}
          </div>
        )}
        <form onSubmit={handleArchiveSubmit} className="space-y-3 text-xs">
          <p className="text-gym-muted leading-relaxed">
            {serverMember?.isArchived
              ? 'Restoring returns this member to the active directory with their exact expiry date and server history preserved.'
              : 'Soft archiving preserves payment, debt, and attendance records, blocks check-in, and releases assigned shoe locker slots as part of the server operation.'}
          </p>
          {!serverMember?.isArchived && (
            <>
              <div>
                <label htmlFor="member-archive-reason" className="font-bold text-gym-muted block mb-1">
                  Cancellation / Archive Reason *
                </label>
                <textarea
                  id="member-archive-reason"
                  rows={3}
                  required
                  placeholder="e.g. Relocated / membership cancelled..."
                  value={archiveReason}
                  onChange={(event) => setArchiveReason(event.target.value)}
                  disabled={archiveSubmitting}
                  className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-xs text-gym-text"
                />
              </div>
              <label className="flex items-start gap-2 cursor-pointer text-[11px] text-gym-text font-semibold">
                <input
                  type="checkbox"
                  checked={archiveConfirmed}
                  onChange={(event) => setArchiveConfirmed(event.target.checked)}
                  disabled={archiveSubmitting}
                  required
                  className="mt-0.5"
                />
                <span>I confirm archiving {serverMember?.fullName} ({serverMember?.memberId}) and releasing assigned locker slots.</span>
              </label>
            </>
          )}
          <div className="flex gap-2 pt-2">
            <button
              type="button"
              onClick={() => setArchiveModalState({ memberId: id, visible: false })}
              disabled={archiveSubmitting}
              className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border font-bold text-gym-text disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                archiveSubmitting
                || (!serverMember?.isArchived && (!archiveConfirmed || !archiveReason.trim()))
              }
              className={`flex-1 py-2 rounded-xl text-white font-black disabled:opacity-50 ${
                serverMember?.isArchived ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {archiveSubmitting
                ? 'Processing...'
                : serverMember?.isArchived ? 'Confirm Restore' : 'Confirm Archive'}
            </button>
          </div>
        </form>
      </div>
    </div>
  ) : null;

  if (memberReadLoading) {
    return (
      <div className="p-16 text-center text-gym-muted">
        <RefreshCw size={24} className="animate-spin text-amber-500 mx-auto mb-3" />
        <div className="text-sm font-semibold">{t('memberRead.loadingProfile')}</div>
      </div>
    );
  }

  if (memberReadError || !serverMember) {
    return (
      <div className="mx-auto max-w-3xl p-8 text-center">
        <div className="mb-4 text-sm text-rose-700 dark:text-rose-300" role="alert">
          {t(memberReadError || 'memberRead.errors.generic')}
        </div>
        <Link to="/" className="text-sm font-bold text-amber-600 hover:underline">
          {t('memberRead.returnToList')}
        </Link>
      </div>
    );
  }

  if (!member) {
    return (
      <div className="mx-auto max-w-5xl p-4 md:p-8">
        <Link to="/" className="mb-5 inline-flex items-center gap-1.5 text-xs font-bold text-gym-muted hover:text-gym-text">
          <ArrowLeft size={16} />
          <span>{t('profile.back')}</span>
        </Link>
        <ServerMemberReadCard
          member={serverMember}
          t={t}
          onEditContact={openEditModal}
          editDisabled={contactSubmitting}
        />
        {isOwner && (
          <button
            type="button"
            onClick={openArchiveModal}
            disabled={archiveSubmitting}
            className="my-4 inline-flex items-center gap-2 rounded-xl border border-gym-border bg-gym-surface px-3 py-2 text-xs font-bold text-gym-text disabled:opacity-50"
          >
            {serverMember.isArchived ? <RotateCcw size={14} /> : <Archive size={14} />}
            {serverMember.isArchived ? 'Restore Member' : 'Archive Member'}
          </button>
        )}
        {lifecycleSuccessBanner}
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-800 dark:text-amber-200" role="status">
          {t('memberRead.legacyProfileUnavailable')}
        </div>
        <div className="mt-5">
          <PaymentHistorySection
            history={paymentHistory}
            loading={paymentHistoryLoading}
            onRetry={retryPaymentHistory}
            t={t}
          />
          <div className="mt-5">
            <AttendanceHistorySection
              history={attendanceHistory}
              loading={attendanceHistoryLoading}
              onRetry={retryAttendanceHistory}
              t={t}
            />
          </div>
        </div>
        {contactEditor}
        {archiveModal}
      </div>
    );
  }

  const isPlanChanged = selectedPlan !== member.plan;
  const isYearly = selectedPlan === 'yearly';
  const balanceDue = member.balanceDue ?? 0;

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto">
      <ServerMemberReadCard
        member={serverMember}
        t={t}
        onEditContact={openEditModal}
        editDisabled={contactSubmitting}
      />
      <div className="mb-5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-[11px] text-amber-800 dark:text-amber-200" role="note">
        {t('memberRead.legacyWorkflowNotice')}
        {legacyMemberWarning && <span className="block mt-1">{t(legacyMemberWarning)}</span>}
      </div>
      <h2 className="mb-3 text-xs font-black uppercase tracking-wide text-gym-muted">
        {t('memberRead.legacySectionTitle')}
      </h2>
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
          {!serverMember.isArchived && (serverMember.isFrozen || serverMember.status !== 'expired') && (
            !serverMember.hasMalformedFreeze || isOwner ? (
              <button
                onClick={openFreezeModal}
                disabled={freezeSubmitting}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all shadow-sm ${
                  serverMember.hasMalformedFreeze
                    ? 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/50 text-amber-700 dark:text-amber-300'
                    : serverMember.isFrozen
                    ? 'bg-cyan-500/15 hover:bg-cyan-500/25 border-cyan-500/50 text-cyan-700 dark:text-cyan-300'
                    : 'bg-gym-surface hover:bg-gym-hover border-gym-border text-gym-text'
                }`}
              >
                {serverMember.isFrozen ? <Play size={14} className="text-cyan-500" /> : <Snowflake size={14} className="text-cyan-500" />}
                <span>
                  {serverMember.hasMalformedFreeze
                    ? 'Recover Malformed Freeze'
                    : serverMember.isFrozen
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
              disabled={archiveSubmitting}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-all shadow-sm ${
                serverMember.isArchived
                  ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/50 text-emerald-700 dark:text-emerald-300'
                  : 'bg-rose-500/10 hover:bg-rose-500/20 border-rose-500/40 text-rose-700 dark:text-rose-300'
              }`}
            >
              {serverMember.isArchived ? <RotateCcw size={14} /> : <Archive size={14} />}
              <span>{serverMember.isArchived ? 'Restore Member' : 'Archive Member'}</span>
            </button>
          )}

          {/* Send SMS Reminder Button */}
          {!serverMember.isArchived && !serverMember.isFrozen && (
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

      {lifecycleSuccessBanner}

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

            {serverMember.isArchived && (
              <div className="mt-3.5 bg-slate-500/15 border border-slate-500/50 text-gym-text rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5 text-slate-300">
                  <Archive size={14} />
                  <span>ARCHIVED MEMBERSHIP — CHECK-IN & RENEWAL BLOCKED</span>
                </div>
                <div className="text-[11px] text-gym-muted">
                  Archived on <strong className="font-mono">{serverMember.archiveDateKey || '—'}</strong> by{' '}
                  <strong>{serverMember.archivedBy?.name || 'Owner'}</strong>
                </div>
                <div className="text-[11px] text-gym-muted">
                  Reason: <strong>{serverMember.archiveReason || '—'}</strong>
                </div>
              </div>
            )}

            {serverMember.isFrozen && serverMember.hasMalformedFreeze && (
              <div className="mt-3.5 bg-amber-500/15 border border-amber-500/50 text-amber-900 dark:text-amber-200 rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5">
                  <Snowflake size={14} className="text-amber-500" />
                  <span>MALFORMED LEGACY FREEZE — RECOVERY REQUIRED</span>
                </div>
                <div className="text-[11px]">{serverMember.malformedFreezeReason}</div>
              </div>
            )}

            {serverMember.needsFreezeHistoryReview && (
              <div className="mt-3 bg-amber-500/10 border border-amber-500/40 text-amber-800 dark:text-amber-300 rounded-xl p-3 text-[11px] font-semibold">
                ⚠️ Freeze history review required: {serverMember.freezeHistoryReviewReason}
              </div>
            )}

            {serverMember.isFrozen && serverMember.freezeState && !serverMember.hasMalformedFreeze && (
              <div className="mt-3.5 bg-cyan-500/15 border border-cyan-500/50 text-cyan-900 dark:text-cyan-200 rounded-xl p-3 text-xs space-y-1">
                <div className="font-black flex items-center gap-1.5">
                  <Snowflake size={14} className="text-cyan-500" />
                  <span>FROZEN MEMBERSHIP — CHECK-IN BLOCKED</span>
                </div>
                <div className="text-[11px]">
                  Frozen since <strong className="font-mono">{serverMember.freezeState.frozenDateKey}</strong> by{' '}
                  <strong>{serverMember.freezeState.frozenBy?.name || 'Staff'}</strong>
                </div>
                <div className="text-[11px]">
                  Reason: <strong>{serverMember.freezeState.reason}</strong> • Original Expiry Preserved:{' '}
                  <strong className="font-mono">{formatLocalDate(serverMember.freezeState.originalExpiryDate || serverMember.expiryDate, 'MMM d, yyyy')}</strong>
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
                {completedRenewal && (
                  <button
                    type="button"
                    onClick={startNewRenewalAttempt}
                    className="ml-auto shrink-0 rounded-lg border border-emerald-600/50 px-2 py-1 text-[10px]"
                  >
                    {t('memberRenewal.startNewAttempt')}
                  </button>
                )}
              </div>
            )}

            {error && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-4 text-xs font-bold flex items-center gap-2">
                <ShieldAlert size={16} className="shrink-0 text-rose-500" />
                <span>{error?.startsWith('memberRenewal.') ? t(error) : error}</span>
                {currentRenewalMatches
                  && renewalAttempt.newAttemptRequired
                  && renewalAttempt.canStartNewAttempt
                  ? (
                    <button
                      type="button"
                      onClick={startNewRenewalAttempt}
                      className="ml-auto rounded-lg border border-rose-500/60 px-2 py-1 text-[10px]"
                    >
                      {t('memberRenewal.startNewAttempt')}
                    </button>
                  )
                  : null}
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
                    disabled={renewalDetailsLocked}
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
                    disabled={renewalDetailsLocked}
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
                    disabled={renewalDetailsLocked}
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
                  onChange={(e) => {
                    setAmount(e.target.value);
                    markRenewalPayloadEdited(selectedPlan, e.target.value, method);
                  }}
                  disabled={renewalDetailsLocked}
                  required
                  className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm font-mono font-bold text-amber-600 dark:text-amber-400 focus:outline-none transition-all"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-gym-muted block mb-1">{t('register.paymentMethod')}</label>
                <select
                  value={method}
                  onChange={(e) => {
                    setMethod(e.target.value);
                    markRenewalPayloadEdited(selectedPlan, amount, e.target.value);
                  }}
                  disabled={renewalDetailsLocked}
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

              {(serverMember.isFrozen || serverMember.isArchived) && (
                <div className="bg-amber-500/15 border border-amber-500/50 text-amber-900 dark:text-amber-200 rounded-xl p-3 text-xs font-bold">
                  {serverMember.isArchived
                    ? 'Restore this archived member before processing a renewal.'
                    : 'Unfreeze this membership before processing a renewal.'}
                </div>
              )}

              <button
                type="submit"
                disabled={renewalLocked}
                className="w-full py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white font-black text-xs md:text-sm tracking-wide shadow-md transition-all disabled:opacity-50 mt-1 focus:outline-none focus:ring-2 focus:ring-amber-500"
              >
                {submitting ? t('common.loading') : t('profile.renewBtn')}
              </button>
            </form>
          </div>
        </div>

        {/* Right Column: Detailed Logs (Payments & Attendance) (7 cols) */}
        <div className="lg:col-span-7 flex flex-col gap-5">
          <PaymentHistorySection
            history={paymentHistory}
            loading={paymentHistoryLoading}
            onRetry={retryPaymentHistory}
            t={t}
          />

          <AttendanceHistorySection
            history={attendanceHistory}
            loading={attendanceHistoryLoading}
            onRetry={retryAttendanceHistory}
            t={t}
          />

          {/* Freeze History Card */}
          <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
              <Snowflake size={16} className="text-cyan-500" />
              <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
                Freeze History ({(serverMember.freezeHistory || []).length})
              </h2>
            </div>

            {(serverMember.freezeHistory || []).length === 0 ? (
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
                    {(serverMember.freezeHistory || []).map((fh) => (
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
          {(serverMember.archiveHistory || []).length > 0 && (
            <div className="bg-gym-card rounded-2xl border border-gym-border p-5 shadow-sm">
              <div className="flex items-center gap-2 mb-3 border-b border-gym-border pb-2.5">
                <Archive size={16} className="text-slate-400" />
                <h2 className="text-xs font-black uppercase tracking-wider text-gym-text">
                  Archive & Restoration History ({serverMember.archiveHistory.length})
                </h2>
              </div>
              <div className="space-y-2">
                {serverMember.archiveHistory.map((ah) => (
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

      {contactEditor}

      {/* Freeze / Unfreeze Modal */}
      {showFreezeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-md w-full relative shadow-2xl">
            <button
              type="button"
              onClick={() => setFreezeModalState({ memberId: id, visible: false })}
              disabled={freezeSubmitting}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>
            <h2 className="text-base font-black text-gym-text uppercase tracking-wider mb-3 flex items-center gap-2">
              {serverMember.isFrozen ? <Play size={16} className="text-cyan-500" /> : <Snowflake size={16} className="text-cyan-500" />}
              <span>
                {serverMember.hasMalformedFreeze
                  ? 'Recover Malformed Freeze'
                  : serverMember.isFrozen
                  ? 'Unfreeze Membership'
                  : 'Freeze Membership'}
              </span>
            </h2>
            {lifecycleError && (
              <div className="bg-rose-500/15 border border-rose-500 text-rose-800 dark:text-rose-200 rounded-xl p-3 mb-3 text-xs font-bold">
                {t(lifecycleError)}
              </div>
            )}
            <form onSubmit={handleFreezeSubmit} className="space-y-3 text-xs">
              {serverMember.isFrozen && serverMember.hasMalformedFreeze ? (
                <>
                  <p className="text-gym-muted leading-relaxed">
                    {t('memberFreeze.recoveryUnavailable')}
                  </p>
                </>
              ) : serverMember.isFrozen && serverMember.freezeState ? (
                <>
                  <div className="bg-gym-surface rounded-xl p-3 border border-gym-border space-y-1">
                    <div>Frozen Date: <strong className="font-mono">{serverMember.freezeState.frozenDateKey}</strong></div>
                    <div>Reason: <strong>{serverMember.freezeState.reason}</strong></div>
                    <div>
                      Projected New Expiry:{' '}
                      <strong className="text-emerald-500 font-mono">
                        {(() => {
                          try {
                            const fDay = toLocalStartOfDay(serverMember.freezeState.frozenDateKey);
                            const uDay = toLocalStartOfDay(unfreezeDate);
                            const ext = Math.max(0, differenceInCalendarDays(uDay, fDay));
                            const baseExp = toLocalStartOfDay(serverMember.freezeState.originalExpiryDate || serverMember.expiryDate);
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
                      disabled={freezeSubmitting}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-sm text-gym-text"
                    />
                  </div>
                </>
              ) : (
                <>
                  <p className="text-gym-muted">
                    Freezing blocks gym entry and preserves the original expiry date ({format(parseLocalDate(serverMember.expiryDate), 'MMM d, yyyy')}). On unfreeze, expiry will be extended by the frozen days.
                  </p>
                  <div>
                    <label className="font-bold text-gym-muted block mb-1">Freeze Date *</label>
                    <input
                      type="date"
                      required
                      value={freezeDate}
                      onChange={(e) => setFreezeDate(e.target.value)}
                      disabled={freezeSubmitting}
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
                      disabled={freezeSubmitting}
                      className="w-full bg-gym-surface border border-gym-border rounded-xl px-3 py-2 text-xs text-gym-text"
                    />
                  </div>
                </>
              )}
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setFreezeModalState({ memberId: id, visible: false })}
                  disabled={freezeSubmitting}
                  className="flex-1 py-2 rounded-xl bg-gym-surface border border-gym-border font-bold text-gym-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={freezeSubmitting || serverMember.hasMalformedFreeze}
                  className="flex-1 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-black disabled:opacity-50"
                >
                  {freezeSubmitting
                    ? 'Processing...'
                    : serverMember.hasMalformedFreeze
                    ? 'Recovery Unavailable'
                    : serverMember.isFrozen
                    ? 'Confirm Unfreeze'
                    : 'Confirm Freeze'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {archiveModal}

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