import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatLocalDate } from '../utils/dateUtils';
import { isValidEthiopianPhone, normalizeEthiopianPhone } from '../utils/phoneUtils';
import { sendSmsNotification } from '../api/client';
import { useAuth } from '../context/authContext';
import {
  MessageSquare,
  Send,
  Copy,
  Check,
  X,
  Phone,
  CheckCircle,
  Languages,
} from 'lucide-react';

export default function SmsModal({ member, onClose }) {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const initialLanguage = ['en', 'am', 'om'].includes(i18n.language) ? i18n.language : 'en';
  const [lang, setLang] = useState(initialLanguage);
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [sentSuccess, setSentSuccess] = useState(false);
  const [dispatchError, setDispatchError] = useState('');
  const submissionInProgress = useRef(false);

  const expiryFormatted = formatLocalDate(member?.expiryDate, 'MMM d, yyyy', t('sms.na'));
  let defaultType = 'custom';
  if (member?.daysLeft === 5) defaultType = 'exp_5';
  else if (member?.daysLeft === 2) defaultType = 'exp_2';
  else if (member?.daysLeft === 0) defaultType = 'exp_0';
  else if (member?.status === 'grace_period') defaultType = 'grace';
  else if (member?.daysLeft > 0 && member.daysLeft < 5) defaultType = 'exp_2';

  const [selectedType, setSelectedType] = useState(defaultType);
  const templateVariables = useMemo(() => ({
    fullName: member?.fullName || '',
    expiryDate: expiryFormatted,
    plan: String(member?.plan || '').toUpperCase(),
  }), [member, expiryFormatted]);

  const getTemplate = (type) => {
    const keyMap = {
      exp_5: 'sms.templates.exp5',
      exp_2: 'sms.templates.exp2',
      exp_0: 'sms.templates.exp0',
      grace: 'sms.templates.grace',
      custom: 'sms.templates.custom',
    };
    return i18n.t(keyMap[type] || 'sms.templates.custom', templateVariables);
  };

  const [customMessage, setCustomMessage] = useState(member ? getTemplate(defaultType) : '');
  const [messageCustomized, setMessageCustomized] = useState(false);

  if (!member) return null;

  const phoneValid = isValidEthiopianPhone(member.phone);
  const cleanPhone = phoneValid ? normalizeEthiopianPhone(member.phone) : '';
  const nativeSmsUrl = `sms:${cleanPhone}?body=${encodeURIComponent(customMessage)}`;

  function handleTypeChange(type) {
    setSelectedType(type);
    setMessageCustomized(false);
    setCustomMessage(getTemplate(type));
  }

  async function handleLangChange(nextLang) {
    await i18n.changeLanguage(nextLang);
    setLang(nextLang);
    if (!messageCustomized) setCustomMessage(getTemplate(selectedType));
  }

  async function handleSend() {
    if (submissionInProgress.current) return;
    setDispatchError('');
    if (!phoneValid) {
      setDispatchError(t('sms.invalidPhone'));
      return;
    }
    if (!customMessage.trim()) {
      setDispatchError(t('sms.emptyMessage'));
      return;
    }

    submissionInProgress.current = true;
    setSending(true);
    try {
      await sendSmsNotification(member._id, customMessage, user, {
        reminderPeriod: selectedType,
        dispatchKind: 'manual',
        translate: t,
      });
      setSentSuccess(true);
      setTimeout(() => setSentSuccess(false), 3000);
    } catch (err) {
      const errorKeys = {
        smsInvalidPhone: 'sms.errors.invalidPhone',
        smsEmptyMessage: 'sms.errors.emptyMessage',
        smsDuplicateDispatch: 'sms.errors.duplicateDispatch',
        smsStorageUnavailable: 'sms.errors.storageUnavailable',
        individualSmsInProgress: 'sms.errors.individualInProgress',
        memberNotFound: 'sms.errors.memberNotFound',
        staffAuthenticationRequired: 'sms.errors.authenticationRequired',
        ownerAuthorizationRequired: 'sms.errors.ownerAuthorizationRequired',
      };
      setDispatchError(t(errorKeys[err?.code] || 'sms.errors.dispatchFailed'));
    } finally {
      submissionInProgress.current = false;
      setSending(false);
    }
  }

  function handleCopy() {
    navigator.clipboard.writeText(customMessage);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-gym-card rounded-2xl border border-gym-border p-6 max-w-lg w-full relative shadow-2xl">
        <button type="button" aria-label={t('common.close')} onClick={onClose} className="absolute top-4 right-4 text-gym-muted hover:text-gym-text p-1 rounded-lg hover:bg-gym-surface">
          <X size={18} />
        </button>
        <div className="flex items-center justify-between mb-4 pr-6">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center text-amber-500">
              <MessageSquare size={18} />
            </div>
            <div>
              <h2 className="text-base font-black text-gym-text leading-tight">{t('sms.modalTitle')}</h2>
              <div className="text-xs text-gym-muted flex items-center gap-1.5 mt-0.5">
                <span>{t('sms.to')}: <strong>{member.fullName}</strong></span>
                <span className="font-mono text-amber-600 dark:text-amber-400">({phoneValid ? cleanPhone : member.phone})</span>
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex flex-wrap gap-1">
            {[
              ['exp_5', 'sms.template5'],
              ['exp_2', 'sms.template2'],
              ['exp_0', 'sms.template0'],
              ['grace', 'sms.templateGrace'],
            ].map(([type, label]) => (
              <button
                type="button"
                key={type}
                onClick={() => handleTypeChange(type)}
                className={`px-2 py-1 rounded-lg text-[10px] font-black uppercase transition-all border ${selectedType === type ? 'bg-amber-500/20 border-amber-500 text-amber-700 dark:text-amber-300' : 'bg-gym-surface border-gym-border text-gym-muted'}`}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <Languages size={12} className="text-amber-500" />
            {['en', 'om', 'am'].map((code) => (
              <button type="button" key={code} onClick={() => handleLangChange(code)} className={`px-2 py-1 rounded-lg border text-[10px] font-bold ${lang === code ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'border-gym-border bg-gym-surface text-gym-muted'}`}>
                {code === 'en' ? 'English' : code === 'om' ? 'Oromoo' : 'አማርኛ'}
              </button>
            ))}
          </div>
        </div>

        <div className="mb-4">
          <textarea
            rows={4}
            value={customMessage}
            onChange={(e) => {
              setMessageCustomized(true);
              setCustomMessage(e.target.value);
            }}
            className="w-full bg-gym-surface border border-gym-border focus:border-amber-500 focus:ring-2 focus:ring-amber-500/30 rounded-xl p-3 text-xs text-gym-text placeholder:text-gym-dim focus:outline-none transition-all leading-relaxed font-medium"
          />
          <div className="flex justify-between items-center text-[10px] text-gym-dim mt-1">
            <span>{t('sms.characterCount', { count: customMessage.length })}</span>
            <span>{t('sms.segmentEstimate')}</span>
          </div>
        </div>

        {!phoneValid && (
          <div role="alert" className="bg-rose-500/15 border border-rose-500/50 text-rose-700 dark:text-rose-300 rounded-xl p-2.5 mb-4 text-xs font-bold">
            {t('sms.invalidPhone')}
          </div>
        )}
        {dispatchError && (
          <div role="alert" className="bg-rose-500/15 border border-rose-500/50 text-rose-700 dark:text-rose-300 rounded-xl p-2.5 mb-4 text-xs font-bold">
            {dispatchError}
          </div>
        )}
        {sentSuccess && (
          <div className="bg-emerald-500/15 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 rounded-xl p-2.5 mb-4 text-xs font-bold flex items-center gap-2">
            <CheckCircle size={15} />
            <span>{t('sms.sentTo', { phone: cleanPhone })}</span>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <button onClick={handleSend} disabled={sending || !phoneValid} className="flex-1 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-rose-600 hover:from-amber-600 hover:to-rose-700 text-white font-black text-xs shadow-md transition-all flex items-center justify-center gap-1.5 disabled:opacity-50">
              <Send size={13} />
              <span>{sending ? t('sms.dispatching') : t('sms.sendNow')}</span>
            </button>
            <button onClick={handleCopy} className="px-3.5 py-2.5 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text transition-all flex items-center gap-1.5">
              {copied ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
              <span>{copied ? t('sms.copiedShort') : t('sms.copy')}</span>
            </button>
          </div>
          {phoneValid && (
            <a href={nativeSmsUrl} className="w-full py-2 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-gym-text text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow-sm">
              <Phone size={13} className="text-cyan-500" />
              <span>{t('sms.openPhoneApp')}</span>
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
