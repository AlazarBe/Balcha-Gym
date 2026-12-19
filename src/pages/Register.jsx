import { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api/httpClient.js';
import {
  calculateRegistrationCentsPreview,
  etbToCents,
  formatCentsAsEtb,
  generateIdempotencyKey,
  memberRegistrationErrorKey,
  normalizeRegistrationPhotoUrl,
  registerMember,
  validateRegistrationAmountCents,
} from '../api/memberMutationService.js';
import { toMemberPresentation } from '../utils/memberPresentation.js';
import { PLAN_PRICES, getPaymentBounds } from '../utils/calculateNewExpiry';
import { formatLocalDate, toLocalDateKey } from '../utils/dateUtils';
import { requireValidEthiopianPhone } from '../utils/phoneUtils';
import MemberCard from '../components/MemberCard';
import {
  getRegistrationAttemptState,
  subscribeToRegistrationAttempt,
  updateRegistrationAttemptState,
} from '../utils/registrationAttemptStore.js';
import {
  UserPlus,
  User,
  ShieldAlert,
  CheckCircle,
  X,
} from 'lucide-react';

function getInitialForm() {
  return {
    fullName: '',
    phone: '',
    photoUrl: '',
    plan: 'monthly',
    joinDate: toLocalDateKey(),
    amount: String(PLAN_PRICES.monthly),
    method: 'cash',
    emergencyContact: '',
    address: '',
  };
}

function getValidPreviewPhotoUrl(rawUrl) {
  try {
    return normalizeRegistrationPhotoUrl(rawUrl);
  } catch {
    return null;
  }
}

export default function Register() {
  const { t } = useTranslation();
  const storedState = getRegistrationAttemptState();
  const [form, setForm] = useState(() => storedState.form ? storedState.form : getInitialForm());
  const [createdMember, setCreatedMember] = useState(storedState.createdMember);
  const [submitting, setSubmitting] = useState(storedState.submitting);
  const [error, setError] = useState(storedState.error);
  const [conflictLocked, setConflictLocked] = useState(storedState.conflictLocked);
  const [newAttemptRequired, setNewAttemptRequired] = useState(storedState.newAttemptRequired);

  const submitInFlightRef = useRef(storedState.submitting);

  useEffect(() => {
    return subscribeToRegistrationAttempt((nextState) => {
      if (nextState.form) setForm(nextState.form);
      setCreatedMember(nextState.createdMember);
      setSubmitting(nextState.submitting);
      submitInFlightRef.current = nextState.submitting;
      setError(nextState.error);
      setConflictLocked(nextState.conflictLocked);
      setNewAttemptRequired(nextState.newAttemptRequired);
    });
  }, []);

  function clearAttemptState() {
    updateRegistrationAttemptState({
      attempt: null,
      conflictLocked: false,
      newAttemptRequired: false,
      error: null,
      generation: getRegistrationAttemptState().generation + 1,
    });
  }

  function handlePlanSelect(planName) {
    if (submitInFlightRef.current) return;
    const defaultAmount = String(PLAN_PRICES[planName] || PLAN_PRICES.monthly);
    const currentState = getRegistrationAttemptState();
    const nextForm = {
      ...form,
      plan: planName,
      amount: defaultAmount,
    };
    setForm(nextForm);
    updateRegistrationAttemptState({
      form: nextForm,
      newAttemptRequired: Boolean(currentState.attempt),
      conflictLocked: false,
      error: null,
    });
  }

  function handleChange(e) {
    if (submitInFlightRef.current) return;
    const { name, value } = e.target;
    const nextForm = { ...form, [name]: value };
    const currentState = getRegistrationAttemptState();
    setForm(nextForm);
    updateRegistrationAttemptState({
      form: nextForm,
      newAttemptRequired: Boolean(currentState.attempt),
      conflictLocked: false,
      error: null,
    });
  }

  function handleClearPhotoUrl() {
    if (submitInFlightRef.current) return;
    const nextForm = { ...form, photoUrl: '' };
    const currentState = getRegistrationAttemptState();
    setForm(nextForm);
    updateRegistrationAttemptState({
      form: nextForm,
      newAttemptRequired: Boolean(currentState.attempt),
      conflictLocked: false,
      error: null,
    });
  }

  let previewSummary = null;
  let previewValidationError = null;
  if (form.joinDate) {
    try {
      previewSummary = calculateRegistrationCentsPreview({
        plan: form.plan,
        joinDate: form.joinDate,
        amountText: form.amount,
      });
    } catch (err) {
      previewValidationError = t(memberRegistrationErrorKey(err));
    }
  }
  const previewExpiryDate = previewSummary?.expiryDate || null;
  const previewPhotoUrl = getValidPreviewPhotoUrl(form.photoUrl);

  async function handleSubmit(e) {
    e.preventDefault();
    if (submitInFlightRef.current) return;

    let payload;
    try {
      const fullName = form.fullName.trim();
      if (!fullName || fullName.length > 120) {
        throw new ApiError('Member full name is invalid.', {
          code: 'INVALID_REGISTRATION_INPUT',
        });
      }

      if (!/^[0-9+\s().-]+$/.test(form.phone)) {
        throw new ApiError('Member phone number is invalid.', {
          code: 'INVALID_MEMBER_PHONE',
        });
      }
      let normalizedPhone;
      try {
        normalizedPhone = requireValidEthiopianPhone(form.phone);
      } catch (phoneError) {
        throw new ApiError(phoneError.message, {
          code: 'INVALID_MEMBER_PHONE',
        });
      }

      const photoUrl = normalizeRegistrationPhotoUrl(form.photoUrl);
      const address = form.address.trim();
      const emergencyContact = form.emergencyContact.trim();
      if (address.length > 500 || emergencyContact.length > 500) {
        throw new ApiError('Member contact details exceed maximum length.', {
          code: 'INVALID_REGISTRATION_INPUT',
        });
      }

      const amountCents = validateRegistrationAmountCents(
        form.plan,
        etbToCents(form.amount),
      );
      calculateRegistrationCentsPreview({
        plan: form.plan,
        joinDate: form.joinDate,
        amountText: form.amount,
      });

      payload = {
        fullName,
        phone: normalizedPhone,
        photoUrl,
        address,
        emergencyContact,
        plan: form.plan,
        joinDate: form.joinDate,
        amountCents,
        method: form.method,
      };
    } catch (err) {
      updateRegistrationAttemptState({
        error: memberRegistrationErrorKey(err),
        conflictLocked: false,
      });
      return;
    }

    const payloadSignature = JSON.stringify(payload);
    const currentAttempt = getRegistrationAttemptState().attempt;
    if (getRegistrationAttemptState().newAttemptRequired) {
      updateRegistrationAttemptState({
        conflictLocked: true,
        newAttemptRequired: true,
        error: 'memberRegister.errors.registrationChanged',
      });
      return;
    }
    if (currentAttempt?.payloadSignature === payloadSignature) {
      if (currentAttempt.conflictLocked) {
        updateRegistrationAttemptState({
          conflictLocked: true,
          error: 'memberRegister.errors.idempotencyConflict',
        });
        return;
      }
    } else {
      try {
        const idempotencyKey = generateIdempotencyKey();
        updateRegistrationAttemptState({
          attempt: {
            idempotencyKey,
            payloadSignature,
            conflictLocked: false,
          },
          newAttemptRequired: false,
        });
      } catch (err) {
        updateRegistrationAttemptState({
          error: memberRegistrationErrorKey(err),
        });
        return;
      }
    }

    const activeAttempt = getRegistrationAttemptState().attempt;
    const { idempotencyKey } = activeAttempt;
    const generation = getRegistrationAttemptState().generation + 1;
    updateRegistrationAttemptState({
      generation,
      submitting: true,
      error: null,
      conflictLocked: false,
    });
    submitInFlightRef.current = true;

    try {
      const result = await registerMember(payload, { idempotencyKey });
      if (generation !== getRegistrationAttemptState().generation) return;
      updateRegistrationAttemptState({
        attempt: null,
        conflictLocked: false,
        newAttemptRequired: false,
        submitting: false,
        createdMember: toMemberPresentation(result.member),
        error: null,
      });
      submitInFlightRef.current = false;
    } catch (err) {
      if (generation !== getRegistrationAttemptState().generation) return;
      const latestAttempt = getRegistrationAttemptState().attempt;
      if (
        err?.code === 'IDEMPOTENCY_CONFLICT'
        && latestAttempt?.idempotencyKey === idempotencyKey
      ) {
        updateRegistrationAttemptState({
          attempt: { ...latestAttempt, conflictLocked: true },
          conflictLocked: true,
        });
      }
      updateRegistrationAttemptState({
        error: memberRegistrationErrorKey(err),
        submitting: false,
      });
      submitInFlightRef.current = false;
    }
  }

  // Success view with generated card
  if (createdMember) {
    return (
      <div className="p-4 md:p-8 max-w-2xl mx-auto text-center">
        <div className="bg-gym-card rounded-2xl border border-gym-border p-6 md:p-8 shadow-md">
          <div className="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/50 flex items-center justify-center text-emerald-600 dark:text-emerald-400 mx-auto mb-4 shadow-sm">
            <CheckCircle size={32} />
          </div>

          <h1 className="text-2xl font-black text-gym-text tracking-tight mb-1">
            {t('register.successTitle')}
          </h1>
          <p className="text-xs md:text-sm text-gym-muted mb-4">
            {t('register.successSub')}{' '}
            <strong className="font-mono text-amber-600 dark:text-amber-400 font-bold">{createdMember.memberId}</strong>
          </p>

          <div
            className="mb-6 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200"
            role="status"
          >
            {t('memberRegister.serverSavedNotice')}
          </div>

          <div className="flex justify-center mb-6">
            <MemberCard member={createdMember} showActions={true} />
          </div>

          <div className="flex flex-wrap gap-2.5 justify-center mt-4 no-print">
            <button
              type="button"
              onClick={() => {
                setCreatedMember(null);
                clearAttemptState();
                const initialForm = getInitialForm();
                setForm(initialForm);
                updateRegistrationAttemptState({
                  form: initialForm,
                  createdMember: null,
                });
              }}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white text-xs md:text-sm font-black shadow-md transition-all focus:outline-none focus:ring-2 focus:ring-amber-500"
            >
              <UserPlus size={16} />
              <span>{t('dashboard.newMember')}</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-4 py-2.5 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs md:text-sm font-bold text-gym-text transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm"
            >
              {t('profile.printCard')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isYearly = form.plan === 'yearly';
  const paymentBounds = getPaymentBounds({ plan: form.plan });
  const balanceDueCents = previewSummary ? previewSummary.balanceDueCents : 0;

  return (
    <div className="p-4 md:p-8 max-w-4xl mx-auto">
      <div className="mb-4">
        <h1 className="text-2xl md:text-3xl font-black text-gym-text tracking-tight">
          {t('register.title')}
        </h1>
        <p className="text-xs md:text-sm text-gym-muted mt-1">
          {t('register.subtitle')}
        </p>
      </div>

      <div
        className="mb-6 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200"
        role="note"
      >
        {t('memberRegister.serverNotice')}
      </div>

      {error && (
        <div
          role="alert"
          className="bg-rose-500/15 border-2 border-rose-500 text-rose-800 dark:text-rose-200 rounded-2xl p-4 mb-6 flex flex-wrap items-center justify-between gap-3 text-xs md:text-sm font-bold shadow-sm"
        >
          <div className="flex items-center gap-3">
            <ShieldAlert size={20} className="text-rose-500 shrink-0" />
            <span>{t(error)}</span>
          </div>
          {(conflictLocked || newAttemptRequired) && (
            <button
              type="button"
              onClick={clearAttemptState}
              disabled={submitting}
              className="rounded-xl border border-rose-500/60 bg-gym-surface px-3 py-1.5 text-xs font-bold text-gym-text hover:bg-gym-hover disabled:opacity-50"
            >
              {t('memberRegister.startNewAttempt')}
            </button>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Left Column: Personal Info & Photo */}
        <div className="bg-gym-card rounded-2xl border border-gym-border p-5 md:p-6 flex flex-col gap-4 shadow-sm">
          <h2 className="text-sm font-extrabold uppercase tracking-wider text-gym-text border-b border-gym-border pb-2.5">
            1. {t('profile.personalDetails')}
          </h2>

          {/* Optional HTTP(S) Photo URL & Preview */}
          <div>
            <label htmlFor="register-photo-url" className="text-xs font-bold text-gym-muted block mb-2">
              {t('memberRegister.photoUrlLabel')}
            </label>
            <div className="flex items-start gap-3">
              <div className="w-16 h-16 rounded-xl bg-gym-surface border-2 border-dashed border-gym-border flex items-center justify-center overflow-hidden shrink-0">
                {previewPhotoUrl ? (
                  <img src={previewPhotoUrl} alt="Preview" className="w-full h-full object-cover" />
                ) : (
                  <User size={24} className="text-gym-dim" />
                )}
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <input
                    id="register-photo-url"
                    type="text"
                    name="photoUrl"
                    maxLength={2048}
                    placeholder={t('memberRegister.photoUrlPlaceholder')}
                    value={form.photoUrl}
                    onChange={handleChange}
                    disabled={submitting}
                    className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text placeholder:text-gym-dim focus:outline-none transition-all disabled:opacity-60"
                  />
                  {form.photoUrl && (
                    <button
                      type="button"
                      onClick={handleClearPhotoUrl}
                      disabled={submitting}
                      aria-label={t('memberRegister.clearPhoto')}
                      title={t('memberRegister.clearPhoto')}
                      className="p-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-gym-muted hover:text-rose-500 transition-colors disabled:opacity-50 shrink-0"
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-gym-muted">
                  {t('memberRegister.photoUrlHelp')}
                </p>
              </div>
            </div>
          </div>

          <div>
            <label htmlFor="register-full-name" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.fullName')} *
            </label>
            <input
              id="register-full-name"
              type="text"
              name="fullName"
              maxLength={120}
              placeholder={t('register.fullNamePlaceholder')}
              value={form.fullName}
              onChange={handleChange}
              required
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text placeholder:text-gym-dim focus:outline-none transition-all font-medium disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="register-phone" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.phone')} *
            </label>
            <input
              id="register-phone"
              type="tel"
              name="phone"
              placeholder={t('register.phonePlaceholder')}
              value={form.phone}
              onChange={handleChange}
              required
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm font-mono text-gym-text placeholder:text-gym-dim focus:outline-none transition-all font-bold disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="register-emergency-contact" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.emergencyContact')}
            </label>
            <input
              id="register-emergency-contact"
              type="text"
              name="emergencyContact"
              maxLength={500}
              placeholder={t('register.emergencyPlaceholder')}
              value={form.emergencyContact}
              onChange={handleChange}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text placeholder:text-gym-dim focus:outline-none transition-all disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="register-address" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.address')}
            </label>
            <input
              id="register-address"
              type="text"
              name="address"
              maxLength={500}
              placeholder={t('register.addressPlaceholder')}
              value={form.address}
              onChange={handleChange}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text placeholder:text-gym-dim focus:outline-none transition-all disabled:opacity-60"
            />
          </div>
        </div>

        {/* Right Column: Plan & Initial Payment */}
        <div className="bg-gym-card rounded-2xl border border-gym-border p-5 md:p-6 flex flex-col gap-4 shadow-sm">
          <h2 className="text-sm font-extrabold uppercase tracking-wider text-gym-text border-b border-gym-border pb-2.5">
            2. {t('register.membershipPlan')} & {t('common.amount')}
          </h2>

          {/* Plan Selector */}
          <div>
            <label className="text-xs font-bold text-gym-muted block mb-2">
              {t('register.membershipPlan')}
            </label>
            <div className="grid grid-cols-3 gap-2">
              <PlanCard
                name="Monthly"
                price="800 ETB"
                duration="30 Days"
                isSelected={form.plan === 'monthly'}
                disabled={submitting}
                onClick={() => handlePlanSelect('monthly')}
              />
              <PlanCard
                name="Quarterly"
                price="2,200 ETB"
                duration="90 Days"
                isSelected={form.plan === 'quarterly'}
                disabled={submitting}
                onClick={() => handlePlanSelect('quarterly')}
              />
              <PlanCard
                name="Yearly"
                price="8,000 ETB"
                duration="365 Days"
                badge="Partial OK"
                isSelected={form.plan === 'yearly'}
                disabled={submitting}
                onClick={() => handlePlanSelect('yearly')}
              />
            </div>
          </div>

          <div>
            <label htmlFor="register-join-date" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.startDate')}
            </label>
            <input
              id="register-join-date"
              type="date"
              name="joinDate"
              value={form.joinDate}
              onChange={handleChange}
              required
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text focus:outline-none transition-all font-medium disabled:opacity-60"
            />
          </div>

          <div>
            <div className="flex justify-between items-center mb-1">
              <label htmlFor="register-amount" className="text-xs font-bold text-gym-muted">
                {t('register.amountPaid')} *
              </label>
              {!isYearly && (
                <span className="text-[10px] text-gym-dim font-bold">
                  {PLAN_PRICES[form.plan]} {t('common.currency')}
                </span>
              )}
            </div>
            <input
              id="register-amount"
              type="number"
              name="amount"
              min={paymentBounds.min}
              max={paymentBounds.max}
              step="0.01"
              value={form.amount}
              onChange={handleChange}
              required
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm font-mono font-black text-amber-600 dark:text-amber-400 focus:outline-none transition-all disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="register-method" className="text-xs font-bold text-gym-muted block mb-1">
              {t('register.paymentMethod')}
            </label>
            <select
              id="register-method"
              name="method"
              value={form.method}
              onChange={handleChange}
              disabled={submitting}
              className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl px-3.5 py-2 text-sm text-gym-text focus:outline-none transition-all font-medium disabled:opacity-60"
            >
              <option value="cash">💵 {t('common.cash')}</option>
              <option value="mobile_money">📱 {t('common.mobileMoney')}</option>
              <option value="other">💳 {t('common.other')}</option>
            </select>
          </div>

          {/* Live Expiry Preview Box */}
          <div className="bg-gym-surface rounded-xl p-3.5 border border-gym-border text-xs">
            <div className="flex justify-between items-center mb-1">
              <span className="text-gym-muted">{t('common.endDate')}:</span>
              <strong className="text-emerald-600 dark:text-emerald-400 font-extrabold text-sm font-mono">
                {previewExpiryDate ? formatLocalDate(previewExpiryDate, 'MMM d, yyyy') : '—'}
              </strong>
            </div>

            {previewValidationError && (
              <div className="text-rose-600 dark:text-rose-400 text-[11px] pt-2 border-t border-gym-border mt-2 font-semibold">
                {previewValidationError}
              </div>
            )}

            {!previewValidationError && isYearly && balanceDueCents > 0 && (
              <div className="text-amber-700 dark:text-amber-400 text-[11px] pt-2 border-t border-gym-border mt-2 font-medium">
                ⚠️ Partial payment: Remaining balance of <strong>{formatCentsAsEtb(balanceDueCents)} ETB</strong>. Access is prorated to covered days.
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white font-black text-sm tracking-wide shadow-md transition-all disabled:opacity-50 mt-1 focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            {submitting ? t('common.loading') : t('register.submitBtn')}
          </button>
        </div>
      </form>
    </div>
  );
}

function PlanCard({ name, price, duration, badge, isSelected, disabled, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`p-3 rounded-xl border text-center transition-all select-none relative disabled:opacity-60 ${
        isSelected
          ? 'bg-amber-500/15 border-amber-500 ring-1 ring-amber-500 text-gym-text shadow-sm'
          : 'bg-gym-surface border-gym-border text-gym-muted hover:border-gym-border/80 hover:bg-gym-hover'
      }`}
    >
      {badge && (
        <span className="absolute -top-2 right-1 text-[8px] font-black uppercase px-1.5 py-0.5 rounded bg-rose-600 text-white shadow-sm">
          {badge}
        </span>
      )}
      <div className="text-xs font-black uppercase tracking-tight text-gym-text">{name}</div>
      <div className={`text-xs font-extrabold my-0.5 font-mono ${isSelected ? 'text-amber-600 dark:text-amber-400' : 'text-gym-muted'}`}>
        {price}
      </div>
      <div className="text-[10px] text-gym-dim">{duration}</div>
    </button>
  );
}