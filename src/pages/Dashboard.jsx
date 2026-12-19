import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getMemberById as getLegacyMemberById, getDashboardSummary, getPendingSmsMembers, autoDispatchSmsReminders, getSmsLogs, getSmsReminderPeriod } from '../api/client';
import { subscribeToMemberArchiveUpdates } from '../api/memberMutationService.js';
import { listMembers } from '../api/memberReadService.js';
import { memberReadErrorKey, toMemberPresentation } from '../utils/memberPresentation.js';
import { useAuth } from '../context/authContext';
import { exportMembersToCsv } from '../utils/exportCsv';
import { formatLocalDate } from '../utils/dateUtils';
import { isValidEthiopianPhone } from '../utils/phoneUtils';
import { subscribeToStorageKeys } from '../utils/storageSync';
import StatusBadge from '../components/StatusBadge';
import SmsModal from '../components/SmsModal';
import FinancialSummaryModal from '../components/FinancialSummaryModal';
import {
  Users,
  UserCheck,
  AlertTriangle,
  XCircle,
  Clock,
  Search,
  UserPlus,
  QrCode,
  ArrowUpRight,
  RefreshCw,
  Calendar,
  Phone,
  Flame,
  Download,
  MessageSquare,
  TrendingUp,
  Send,
  Zap,
  CheckCircle,
  FileText,
  X,
  Snowflake,
} from 'lucide-react';

const MEMBER_PAGE_SIZE = 25;

export default function Dashboard() {
  const { t, i18n } = useTranslation();
  const { isOwner, user } = useAuth();
  const [memberPage, setMemberPage] = useState(null);
  const [summary, setSummary] = useState(null);
  const [activeTab, setActiveTab] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingMoreKey, setLoadingMoreKey] = useState(null);
  const [memberActionError, setMemberActionError] = useState(null);
  const memberRequestGeneration = useRef(0);

  // Automated SMS Engine State
  const [pendingSmsMembers, setPendingSmsMembers] = useState([]);
  const [smsStorageError, setSmsStorageError] = useState(false);
  const [autoSmsSending, setAutoSmsSending] = useState(false);
  const [autoSmsResult, setAutoSmsResult] = useState(null);
  const [showSmsLogsModal, setShowSmsLogsModal] = useState(false);
  const [smsLogs, setSmsLogs] = useState([]);

  // Modals state
  const [smsTargetMember, setSmsTargetMember] = useState(null);
  const [showFinancialModal, setShowFinancialModal] = useState(false);

  const [reloadNonce, setReloadNonce] = useState(0);
  const [memberRetryNonce, setMemberRetryNonce] = useState(0);
  const normalizedSearchQuery = searchQuery.trim();
  const archivedFilter = activeTab === 'archived';
  const memberQueryKey = JSON.stringify([archivedFilter, normalizedSearchQuery, memberRetryNonce]);
  const hasCurrentMemberPage = memberPage?.key === memberQueryKey;
  const members = hasCurrentMemberPage ? memberPage.members : [];
  const nextMemberCursor = hasCurrentMemberPage ? memberPage.nextCursor : null;
  const memberReadError = hasCurrentMemberPage ? memberPage.error : null;
  const loading = !hasCurrentMemberPage;
  const loadingMore = loadingMoreKey?.key === memberQueryKey
    && loadingMoreKey.generation === memberRequestGeneration.current;

  useEffect(() => {
    let active = true;
    Promise.all([
      getDashboardSummary(),
      getPendingSmsMembers(),
      getSmsLogs(),
    ])
      .then(([summaryData, pendingSms, logs]) => {
        if (!active) return;
        setSummary(summaryData);
        setPendingSmsMembers(pendingSms);
        setSmsLogs(logs);
        setSmsStorageError(false);
      })
      .catch((err) => {
        if (active) {
          console.error(err);
          if (err?.code === 'smsStorageUnavailable') setSmsStorageError(true);
        }
      });

    return () => {
      active = false;
    };
  }, [reloadNonce]);

  useEffect(() => {
    let active = true;
    const generation = ++memberRequestGeneration.current;

    listMembers({
      isArchived: archivedFilter,
      search: normalizedSearchQuery || undefined,
      limit: MEMBER_PAGE_SIZE,
    })
      .then((page) => {
        if (!active || generation !== memberRequestGeneration.current) return;
        setMemberPage({
          key: memberQueryKey,
          members: page.members.map(toMemberPresentation),
          nextCursor: page.nextCursor,
          error: null,
        });
      })
      .catch((error) => {
        if (!active || generation !== memberRequestGeneration.current) return;
        setMemberPage({
          key: memberQueryKey,
          members: [],
          nextCursor: null,
          error: memberReadErrorKey(error),
        });
      });

    return () => {
      active = false;
    };
  }, [archivedFilter, normalizedSearchQuery, memberRetryNonce, memberQueryKey]);

  useEffect(() => subscribeToMemberArchiveUpdates(() => {
    setMemberRetryNonce((nonce) => nonce + 1);
  }), []);

  useEffect(() => {
    return subscribeToStorageKeys(
      ['balcha_gym_members', 'balcha_gym_payments', 'balcha_gym_sms_logs'],
      () => {
        setReloadNonce((n) => n + 1);
      }
    );
  }, []);

  async function handleRunAutoSms() {
    if (!isOwner || pendingSmsMembers.length === 0) return;
    setAutoSmsSending(true);
    setAutoSmsResult(null);
    try {
      const res = await autoDispatchSmsReminders({
        lang: i18n.language || 'en',
        actor: user,
        translate: t,
      });
      setAutoSmsResult(t('sms.dispatchComplete', { count: res.sentCount }));
      setReloadNonce((n) => n + 1);
      setTimeout(() => setAutoSmsResult(null), 5000);
    } catch (err) {
      const errorKey =
        err?.code === 'bulkSmsInProgress'
          ? 'sms.errors.bulkInProgress'
          : err?.code === 'ownerAuthorizationRequired'
          ? 'sms.errors.ownerAuthorizationRequired'
          : err?.code === 'staffAuthenticationRequired'
          ? 'sms.errors.authenticationRequired'
          : 'sms.errors.dispatchFailed';
      alert(t(errorKey));
    } finally {
      setAutoSmsSending(false);
    }
  }

  async function handleLoadMoreMembers() {
    if (!nextMemberCursor || loadingMore) return;
    const generation = memberRequestGeneration.current;
    setLoadingMoreKey({ key: memberQueryKey, generation });
    try {
      const page = await listMembers({
        isArchived: archivedFilter,
        search: normalizedSearchQuery || undefined,
        limit: MEMBER_PAGE_SIZE,
        cursor: nextMemberCursor,
      });
      if (generation !== memberRequestGeneration.current) return;
      setMemberPage((current) => (
        current?.key === memberQueryKey
          ? {
              ...current,
              members: [...current.members, ...page.members.map(toMemberPresentation)],
              nextCursor: page.nextCursor,
              error: null,
            }
          : current
      ));
    } catch (error) {
      if (generation === memberRequestGeneration.current) {
        setMemberPage((current) => (
          current?.key === memberQueryKey
            ? { ...current, error: memberReadErrorKey(error) }
            : current
        ));
      }
    } finally {
      if (generation === memberRequestGeneration.current) setLoadingMoreKey(null);
    }
  }

  async function handleOpenSms(member) {
    setMemberActionError(null);
    try {
      const legacyMember = await getLegacyMemberById(member.memberId);
      setSmsTargetMember(legacyMember);
    } catch {
      setMemberActionError(t('memberRead.legacySmsUnavailable'));
    }
  }

  const displayedMembers = members.filter((member) => {
    if (activeTab === 'all' || activeTab === 'archived') return true;
    if (activeTab === 'exp_0') return member.daysLeft === 0;
    if (activeTab === 'exp_2') return member.daysLeft === 2;
    if (activeTab === 'exp_5') return member.daysLeft === 5;
    return member.status === activeTab;
  });

  function handleExportCsv() {
    if (!isOwner || displayedMembers.length === 0) return;
    try {
      exportMembersToCsv(displayedMembers, activeTab, user);
    } catch (err) {
      alert(err.message);
    }
  }

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto">
      {/* Top Header & Fast Action Buttons */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-black text-gym-text tracking-tight">
            {t('dashboard.title')}
          </h1>
          <p className="text-xs md:text-sm text-gym-muted mt-1">
            {t('dashboard.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Owner Only Financial Overview Button */}
          {isOwner && (
            <button
              onClick={() => setShowFinancialModal(true)}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-500/20 to-amber-600/20 hover:from-amber-500/30 hover:to-amber-600/30 border border-amber-500/50 text-xs md:text-sm font-black text-amber-700 dark:text-amber-300 transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
              title="View gym revenue and payment channels"
            >
              <TrendingUp size={15} className="text-amber-500" />
              <span>{t('dashboard.financials')}</span>
            </button>
          )}

          {/* Owner Only Export CSV Button */}
          {isOwner && (
            <button
              onClick={handleExportCsv}
              disabled={displayedMembers.length === 0}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs md:text-sm font-bold text-gym-text transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm disabled:opacity-50"
              title="Download currently filtered members spreadsheet"
            >
              <Download size={15} className="text-emerald-500" />
              <span>{t('common.exportCsv')}</span>
            </button>
          )}

          <Link
            to="/scan"
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs md:text-sm font-bold text-gym-text transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
          >
            <QrCode size={15} className="text-emerald-500" />
            <span>{t('dashboard.scanPass')}</span>
          </Link>

          <Link
            to="/register"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white text-xs md:text-sm font-black transition-all shadow-md shadow-amber-950/20 focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            <UserPlus size={15} />
            <span>{t('dashboard.newMember')}</span>
          </Link>
        </div>
      </div>

      {/* Automated Expiry SMS Service Banner */}
      <div className="bg-gradient-to-r from-purple-500/10 via-amber-500/10 to-rose-500/10 border border-purple-500/30 rounded-2xl p-4 mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-purple-500/20 text-purple-600 dark:text-purple-400 flex items-center justify-center shrink-0 border border-purple-500/40 shadow-sm">
            <Zap size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-xs md:text-sm font-black text-gym-text uppercase tracking-wide">
                {t('sms.engineTitle')}
              </h3>
              <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                {t('sms.gateway')}
              </span>
            </div>
            <p className="text-[11px] md:text-xs text-gym-muted mt-0.5">
              {pendingSmsMembers.length > 0
                ? t('sms.pendingCount', { count: pendingSmsMembers.length })
                : t('sms.allUpToDate')}
            </p>
            {smsStorageError && (
              <p role="alert" className="text-[11px] text-red-600 dark:text-red-400 mt-1">
                {t('sms.errors.storageUnavailable')}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isOwner && pendingSmsMembers.length > 0 && (
            <button
              onClick={handleRunAutoSms}
              disabled={autoSmsSending}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white font-black text-xs shadow-md transition-all disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-purple-500"
            >
              {autoSmsSending ? (
                <RefreshCw size={13} className="animate-spin" />
              ) : (
                <Send size={13} />
              )}
              <span>{autoSmsSending ? t('sms.autoDispatching') : t('sms.autoDispatch', { count: pendingSmsMembers.length })}</span>
            </button>
          )}
          {!isOwner && pendingSmsMembers.length > 0 && (
            <span className="text-[10px] font-bold uppercase px-2.5 py-1 rounded-lg bg-gym-surface border border-gym-border text-gym-muted">
              {t('sms.ownerOnly')}
            </span>
          )}

          <button
            onClick={() => setShowSmsLogsModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text transition-all shadow-sm"
            title={t('sms.ledgerTitle')}
          >
            <FileText size={13} className="text-cyan-500" />
            <span>{t('sms.viewLogs', { count: smsLogs.length })}</span>
          </button>
        </div>
      </div>

      {autoSmsResult && (
        <div className="bg-emerald-500/15 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 rounded-xl p-3 mb-6 text-xs font-bold flex items-center gap-2 shadow-sm">
          <CheckCircle size={16} className="shrink-0" />
          <span>{autoSmsResult}</span>
        </div>
      )}

      {/* Stat Metric Cards Grid */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 mb-6">
          <StatCard
            label={t('dashboard.total')}
            value={summary.total}
            icon={Users}
            colorClass="text-amber-500"
            borderClass="border-amber-500/40"
            bgClass="bg-amber-500/10"
            isActive={activeTab === 'all'}
            onClick={() => setActiveTab('all')}
          />
          <StatCard
            label={t('dashboard.active')}
            value={summary.active}
            icon={UserCheck}
            colorClass="text-emerald-500"
            borderClass="border-emerald-500/40"
            bgClass="bg-emerald-500/10"
            isActive={activeTab === 'active'}
            onClick={() => setActiveTab('active')}
          />
          <StatCard
            label={t('dashboard.grace')}
            value={summary.grace}
            icon={AlertTriangle}
            colorClass="text-amber-500"
            borderClass="border-amber-400/50"
            bgClass="bg-amber-500/15"
            badge={t('common.expiringSoon')}
            isActive={activeTab === 'grace_period'}
            onClick={() => setActiveTab('grace_period')}
          />
          <StatCard
            label={t('dashboard.today0d')}
            value={summary.expiringToday}
            icon={Flame}
            colorClass="text-rose-500"
            borderClass="border-rose-500/40"
            bgClass="bg-rose-500/10"
            isActive={activeTab === 'exp_0'}
            onClick={() => setActiveTab('exp_0')}
          />
          <StatCard
            label={t('dashboard.in2Days')}
            value={summary.expiring2}
            icon={Clock}
            colorClass="text-orange-500"
            borderClass="border-orange-500/40"
            bgClass="bg-orange-500/10"
            isActive={activeTab === 'exp_2'}
            onClick={() => setActiveTab('exp_2')}
          />
          <StatCard
            label={t('dashboard.in5Days')}
            value={summary.expiring5}
            icon={Calendar}
            colorClass="text-purple-500"
            borderClass="border-purple-500/40"
            bgClass="bg-purple-500/10"
            isActive={activeTab === 'exp_5'}
            onClick={() => setActiveTab('exp_5')}
          />
          <StatCard
            label={t('common.frozen')}
            value={summary.frozen}
            icon={Snowflake}
            colorClass="text-cyan-500"
            borderClass="border-cyan-500/40"
            bgClass="bg-cyan-500/10"
            isActive={activeTab === 'frozen'}
            onClick={() => setActiveTab('frozen')}
          />
          <StatCard
            label={t('dashboard.expired')}
            value={summary.expired}
            icon={XCircle}
            colorClass="text-red-500"
            borderClass="border-red-500/40"
            bgClass="bg-red-500/10"
            isActive={activeTab === 'expired'}
            onClick={() => setActiveTab('expired')}
          />
        </div>
      )}

      {/* Main Members Data Table Card */}
      <div className="bg-gym-card rounded-2xl border border-gym-border p-4 md:p-5 shadow-sm">
        <p className="text-[11px] text-gym-muted mb-3">{t('memberRead.sourceNotice')}</p>
        {!['all', 'archived'].includes(activeTab) && nextMemberCursor && (
          <p className="mb-3 text-[11px] text-gym-muted" role="status">
            {t('memberRead.statusFilterPaginationNote')}
          </p>
        )}
        {/* Table Filter Tabs & Search Bar */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-5">
          {/* Expiry Window Filter Pills */}
          <div className="flex flex-wrap gap-1.5">
            <FilterTab
              label={t('dashboard.allMembers')}
              active={activeTab === 'all'}
              onClick={() => setActiveTab('all')}
            />
            <FilterTab
              label={t('dashboard.active')}
              active={activeTab === 'active'}
              activeClass="bg-emerald-500/15 border-emerald-500 text-emerald-700 dark:text-emerald-300"
              onClick={() => setActiveTab('active')}
            />
            <FilterTab
              label={t('common.expiringSoon')}
              active={activeTab === 'grace_period'}
              activeClass="bg-amber-500/15 border-amber-500 text-amber-700 dark:text-amber-300"
              onClick={() => setActiveTab('grace_period')}
            />
            <FilterTab
              label={t('dashboard.today0d')}
              active={activeTab === 'exp_0'}
              activeClass="bg-rose-500/15 border-rose-500 text-rose-700 dark:text-rose-300"
              onClick={() => setActiveTab('exp_0')}
            />
            <FilterTab
              label={t('dashboard.in2Days')}
              active={activeTab === 'exp_2'}
              activeClass="bg-orange-500/15 border-orange-500 text-orange-700 dark:text-orange-300"
              onClick={() => setActiveTab('exp_2')}
            />
            <FilterTab
              label={t('dashboard.in5Days')}
              active={activeTab === 'exp_5'}
              activeClass="bg-purple-500/15 border-purple-500 text-purple-700 dark:text-purple-300"
              onClick={() => setActiveTab('exp_5')}
            />
            <FilterTab
              label={t('common.frozen')}
              active={activeTab === 'frozen'}
              activeClass="bg-cyan-500/15 border-cyan-500 text-cyan-700 dark:text-cyan-300"
              onClick={() => setActiveTab('frozen')}
            />
            <FilterTab
              label={t('dashboard.expired')}
              active={activeTab === 'expired'}
              activeClass="bg-red-500/15 border-red-500 text-red-700 dark:text-red-300"
              onClick={() => setActiveTab('expired')}
            />
            <FilterTab
              label={`${t('sms.archived')} (${summary?.archived ?? 0})`}
              active={activeTab === 'archived'}
              activeClass="bg-slate-500/20 border-slate-500 text-gym-text"
              onClick={() => setActiveTab('archived')}
            />
          </div>

          {/* Quick Search */}
          <div className="relative min-w-[240px]">
            <Search
              size={15}
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gym-muted"
            />
            <input
              type="text"
              placeholder={t('memberRead.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl pl-9 pr-3 py-1.5 text-xs text-gym-text placeholder:text-gym-dim focus:outline-none transition-all font-medium"
            />
          </div>
        </div>

        {/* Responsive Table */}
        {memberReadError && (
          <div className="mb-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300" role="alert">
            <div className="flex items-center justify-between gap-3">
              <span>{t(memberReadError)}</span>
              <button
                type="button"
                onClick={() => setMemberRetryNonce((nonce) => nonce + 1)}
                className="font-bold underline"
              >
                {t('memberRead.retry')}
              </button>
            </div>
          </div>
        )}
        {memberActionError && (
          <div className="mb-3 text-xs text-amber-700 dark:text-amber-300" role="status">
            {memberActionError}
          </div>
        )}
        <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-card">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-gym-surface text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                <th className="py-3 px-4">{t('dashboard.member')}</th>
                <th className="py-3 px-3">{t('dashboard.memberId')}</th>
                <th className="py-3 px-3">{t('dashboard.phone')}</th>
                <th className="py-3 px-3">{t('dashboard.plan')}</th>
                <th className="py-3 px-3">{t('dashboard.expiryDate')}</th>
                <th className="py-3 px-3">{t('dashboard.status')}</th>
                <th className="py-3 px-4 text-right">{t('dashboard.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gym-border">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-gym-muted">
                    <div className="inline-flex items-center gap-2 font-semibold">
                      <RefreshCw size={16} className="animate-spin text-amber-500" />
                      <span>{t('dashboard.loadingMembers')}</span>
                    </div>
                  </td>
                </tr>
              ) : memberReadError ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-gym-dim">
                    {t('memberRead.listUnavailable')}
                  </td>
                </tr>
              ) : displayedMembers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-gym-dim">
                    {nextMemberCursor
                      ? t('memberRead.noMatchingMembersPage')
                      : t('dashboard.noMembersFound')}
                  </td>
                </tr>
              ) : (
                displayedMembers.map((m) => {
                  const needsReminder =
                    getSmsReminderPeriod(m) !== null &&
                    isValidEthiopianPhone(m.phone);

                  return (
                    <tr key={m.memberId} className="hover:bg-gym-surface/60 transition-colors">
                      {/* Member Portrait + Name */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-3">
                          <img
                            src={m.photoUrl || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100'}
                            alt={m.fullName}
                            className="w-9 h-9 rounded-xl object-cover border border-gym-border shrink-0"
                          />
                          <div className="min-w-0">
                            <Link
                              to={`/members/${encodeURIComponent(m.memberId)}`}
                              className="font-extrabold text-gym-text hover:text-amber-500 transition-colors inline-flex items-center gap-1"
                            >
                              <span className="truncate">{m.fullName}</span>
                              <ArrowUpRight size={12} className="text-gym-dim shrink-0" />
                            </Link>
                            <div className="text-[10px] text-gym-dim">
                              {t('common.joined')} {formatLocalDate(m.joinDate, 'MMM d, yyyy')}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Member ID */}
                      <td className="py-3 px-3">
                        <span className="font-mono font-bold text-amber-600 dark:text-amber-400 text-xs">
                          {m.memberId}
                        </span>
                      </td>

                      {/* Phone */}
                      <td className="py-3 px-3 text-gym-text">
                        <div className="flex items-center gap-1.5 font-mono text-[11px]">
                          <Phone size={11} className="text-gym-dim" />
                          <span>{m.phone}</span>
                        </div>
                      </td>

                      {/* Plan */}
                      <td className="py-3 px-3">
                        <span className="px-2 py-0.5 rounded-md bg-gym-surface border border-gym-border font-bold uppercase text-[10px] text-gym-text">
                          {m.plan}
                        </span>
                      </td>

                      {/* Expiry Date + Countdown */}
                      <td className="py-3 px-3">
                        <div className="font-bold text-gym-text text-xs">
                          {formatLocalDate(m.expiryDate, 'MMM d, yyyy')}
                        </div>
                        <div
                          className={`text-[10px] font-bold mt-0.5 ${m.daysLeft === 0
                              ? 'text-rose-600 dark:text-rose-400'
                              : m.daysLeft > 0 && m.daysLeft <= 5
                                ? 'text-amber-600 dark:text-amber-400'
                                : m.daysLeft !== null && m.daysLeft < 0
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-gym-dim'
                            }`}
                        >
                          {m.daysLeft === null || m.daysLeft === undefined
                            ? t('sms.unavailable')
                            : m.daysLeft === 0
                              ? `🚨 ${t('common.expiresToday')}`
                              : m.daysLeft > 0
                                ? `${m.daysLeft} ${t('common.daysRemaining')}`
                                : `${Math.abs(m.daysLeft)} ${t('common.daysOverdue')}`}
                        </div>
                      </td>

                      {/* Status Badge */}
                      <td className="py-3 px-3">
                        <StatusBadge status={m.status} size="sm" />
                      </td>

                      {/* Actions (SMS Reminder + Renew) */}
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {needsReminder && (
                            <button
                              onClick={() => handleOpenSms(m)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-[11px] font-bold text-amber-700 dark:text-amber-300 transition-all"
                              title={t('sms.modalTitle')}
                            >
                              <MessageSquare size={12} />
                              <span>{t('common.sms')}</span>
                            </button>
                          )}

                          <Link
                            to={`/members/${encodeURIComponent(m.memberId)}`}
                            className="inline-flex items-center px-2.5 py-1 rounded-lg bg-gym-surface hover:bg-gym-hover border border-gym-border text-[11px] font-bold text-gym-text transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
                          >
                            {t('common.viewRenew')}
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {nextMemberCursor && (
          <div className="mt-4 flex justify-center">
            <button
              type="button"
              onClick={handleLoadMoreMembers}
              disabled={loadingMore}
              className="inline-flex items-center gap-2 rounded-xl border border-gym-border bg-gym-surface px-4 py-2 text-xs font-bold text-gym-text disabled:opacity-50"
            >
              {loadingMore && <RefreshCw size={13} className="animate-spin" />}
              {loadingMore ? t('memberRead.loadingMore') : t('memberRead.loadMore')}
            </button>
          </div>
        )}
      </div>

      {/* SMS Reminder Modal */}
      {smsTargetMember && (
        <SmsModal
          member={smsTargetMember}
          onClose={() => setSmsTargetMember(null)}
        />
      )}

      {/* Financial Overview Modal for Owner */}
      {showFinancialModal && (
        <FinancialSummaryModal
          onClose={() => setShowFinancialModal(false)}
        />
      )}

      {/* SMS Logs Ledger Modal */}
      {showSmsLogsModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-3xl w-full relative shadow-2xl max-h-[85vh] flex flex-col">
            <button
              onClick={() => setShowSmsLogsModal(false)}
              className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1.5 rounded-lg hover:bg-gym-surface"
            >
              <X size={18} />
            </button>

            <div className="flex items-center gap-2.5 mb-1 pb-3 border-b border-gym-border">
              <div className="w-9 h-9 rounded-xl bg-purple-500/15 border border-purple-500/40 flex items-center justify-center text-purple-500">
                <FileText size={18} />
              </div>
              <div>
                <h2 className="text-base font-black text-gym-text leading-tight">
                  {t('sms.ledgerTitle')}
                </h2>
                <p className="text-xs text-gym-muted">
                  {t('sms.ledgerDescription')}
                </p>
              </div>
            </div>

            <div className="overflow-y-auto flex-1 mt-3">
              {smsLogs.length === 0 ? (
                <div className="py-12 text-center text-gym-dim text-xs font-medium">
                  {t('sms.noLogs')}
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-gym-border bg-gym-surface">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-gym-card text-gym-muted uppercase font-bold tracking-wider text-[10px] border-b border-gym-border">
                        <th className="py-2.5 px-3">{t('sms.sentAt')}</th>
                        <th className="py-2.5 px-3">{t('dashboard.member')}</th>
                        <th className="py-2.5 px-3">{t('dashboard.phone')}</th>
                        <th className="py-2.5 px-3">{t('sms.type')}</th>
                        <th className="py-2.5 px-3">{t('sms.messageSnippet')}</th>
                        <th className="py-2.5 px-3 text-right">{t('sms.status')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gym-border">
                      {smsLogs.map((log) => (
                        <tr key={log.id} className="hover:bg-gym-card/60 transition-colors">
                          <td className="py-2.5 px-3 font-mono text-[10px] text-gym-dim whitespace-nowrap">
                            {formatLocalDate(log.sentAt, 'MMM d, h:mm a', '—')}
                          </td>
                          <td className="py-2.5 px-3 font-bold text-gym-text whitespace-nowrap">
                            {log.memberName}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-xs text-amber-600 dark:text-amber-400 font-bold whitespace-nowrap">
                            {log.phone}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gym-card border border-gym-border text-gym-muted whitespace-nowrap">
                              {log.type || t('sms.engineTitle')}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-gym-muted text-[11px] max-w-xs truncate" title={log.message}>
                            {log.message}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-700 dark:text-emerald-400 text-[10px] font-black">
                              <CheckCircle size={10} />
                              <span>{log.status}</span>
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StatCard({ label, value, icon: Icon, colorClass, borderClass, bgClass, badge, isActive, onClick }) {
  return (
    <div
      onClick={onClick}
      className={`rounded-2xl p-3.5 border transition-all cursor-pointer select-none relative overflow-hidden ${isActive
          ? `bg-gym-card ${borderClass} ring-2 ring-amber-500/50 shadow-md`
          : 'bg-gym-card border-gym-border hover:border-gym-border/80 hover:bg-gym-surface/40'
        }`}
    >
      <div className="flex justify-between items-start mb-1.5">
        <div className={`w-7 h-7 rounded-lg ${bgClass} flex items-center justify-center ${colorClass}`}>
          <Icon size={14} />
        </div>
        {badge && (
          <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-600 dark:text-amber-300 border border-amber-500/30">
            {badge}
          </span>
        )}
      </div>
      <div className="text-xl font-black text-gym-text font-mono leading-none">
        {value ?? 0}
      </div>
      <div className="text-[10px] text-gym-muted font-bold tracking-tight uppercase mt-1">
        {label}
      </div>
    </div>
  );
}

function FilterTab({ label, active, activeClass = 'bg-amber-500/15 border-amber-500 text-amber-700 dark:text-amber-300 font-bold', onClick }) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1 rounded-lg text-xs transition-all border font-medium focus:outline-none focus:ring-2 focus:ring-amber-500 ${active
          ? `${activeClass} shadow-sm font-extrabold`
          : 'bg-gym-surface border-gym-border text-gym-muted hover:text-gym-text hover:bg-gym-hover'
        }`}
    >
      {label}
    </button>
  );
}