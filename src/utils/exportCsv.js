// src/utils/exportCsv.js
import { format } from 'date-fns';
import { formatLocalDate } from './dateUtils.js';
import { requireStaffActor } from '../api/client.js';

function downloadCsvFile(csvContent, fileName) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    return;
  }
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', fileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export function escapeCsvCell(cell) {
  if (cell === null || cell === undefined) return '""';
  let str = typeof cell === 'number' && Number.isFinite(cell)
    ? String(cell)
    : String(cell);

  if (typeof cell === 'string') {
    let firstVisibleIndex = 0;
    while (firstVisibleIndex < str.length) {
      const code = str.charCodeAt(firstVisibleIndex);
      const char = str[firstVisibleIndex];
      if (
        code <= 32 ||
        code === 127 ||
        code === 160 ||
        code === 0xfeff ||
        (code >= 0x80 && code <= 0x9f) ||
        /\s/u.test(char)
      ) {
        firstVisibleIndex += 1;
      } else {
        break;
      }
    }
    const candidate = str.slice(firstVisibleIndex);
    const negativeNumber =
      firstVisibleIndex === 0 &&
      /^-(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(candidate);
    const dangerousFormulaPrefix = /^[=+\-@]/.test(candidate);
    if (dangerousFormulaPrefix && !negativeNumber) {
      str = `'${str}`;
    }
  }

  str = str.replace(/"/g, '""');
  return `"${str}"`;
}

/**
 * Export member list to CSV (Owner-only)
 */
export function exportMembersToCsv(members, filterName = 'All', actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'export member list CSV' });

  const headers = [
    'Member ID',
    'Full Name',
    'Phone',
    'Plan',
    'Join Date',
    'Expiry Date',
    'Days Remaining/Overdue',
    'Status',
    'Emergency Contact',
  ];

  const rows = members.map((m) => [
    m.memberId,
    m.fullName,
    m.phone,
    m.plan.toUpperCase(),
    formatLocalDate(m.joinDate, 'yyyy-MM-dd', 'Invalid Date'),
    formatLocalDate(m.expiryDate, 'yyyy-MM-dd', 'Invalid Date'),
    m.daysLeft ?? 'N/A',
    m.status.toUpperCase(),
    m.emergencyContact || 'N/A',
  ]);

  const csvContent = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ].join('\n');

  const timestamp = format(new Date(), 'yyyy-MM-dd_HHmm');
  const fileName = `BalchaGym_Members_${filterName}_${timestamp}.csv`;
  downloadCsvFile(csvContent, fileName);
  return { fileName, csvContent, rowCount: rows.length };
}

/**
 * Export daily attendance to CSV
 */
export function exportAttendanceToCsv(records, dateStr, actor) {
  requireStaffActor(actor, { ownerOnly: false, actionLabel: 'export attendance CSV' });
  const headers = [
    'Date',
    'Member ID',
    'Full Name',
    'Plan',
    'Check-In Time',
    'Check-Out Time',
    'Status',
  ];

  const rows = records.map((r) => [
    r.date,
    r.memberIdLabel,
    r.memberName,
    (r.plan || '').toUpperCase(),
    r.checkIn ? format(new Date(r.checkIn), 'hh:mm:ss a') : '—',
    r.checkOut ? format(new Date(r.checkOut), 'hh:mm:ss a') : 'Active in Gym',
    r.checkOut ? 'COMPLETED' : 'WORKING_OUT',
  ]);

  const csvContent = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ].join('\n');

  downloadCsvFile(csvContent, `BalchaGym_Attendance_${dateStr}.csv`);
}

/**
 * Export payment receipts / financial log to CSV (Owner-only)
 */
export function exportPaymentsToCsv(payments, actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'export financial payments CSV' });

  const headers = [
    'Date',
    'Receipt ID',
    'Member ID',
    'Member Name',
    'Amount (ETB)',
    'Payment Method',
    'Covers Until',
    'Is Partial',
    'Balance Due (ETB)',
  ];

  const rows = payments.map((p) => [
    formatLocalDate(p.createdAt, 'yyyy-MM-dd HH:mm', 'Invalid / Missing Date'),
    p._id,
    p.memberIdLabel || '—',
    p.memberName || '—',
    p.amount,
    p.method.replace('_', ' ').toUpperCase(),
    p.coversUntil ? formatLocalDate(p.coversUntil, 'yyyy-MM-dd', 'Invalid Date') : '—',
    p.isPartial ? 'YES' : 'NO',
    p.balanceDue || 0,
  ]);

  const csvContent = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ].join('\n');

  const timestamp = format(new Date(), 'yyyy-MM-dd_HHmm');
  const fileName = `BalchaGym_Financial_Payments_${timestamp}.csv`;
  downloadCsvFile(csvContent, fileName);
  return { fileName, csvContent, rowCount: rows.length };
}
