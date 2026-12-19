import { getStatus, getDaysRemaining } from '../mock/data.js';

const READ_ERRORS = [
  {
    matches: (error) => error?.code === 'MEMBER_NOT_FOUND' || error?.status === 404,
    key: 'memberRead.errors.notFound',
  },
  {
    matches: (error) => error?.status === 401 || error?.code === 'SESSION_INVALID',
    key: 'memberRead.errors.sessionExpired',
  },
  {
    matches: (error) => error?.status === 400 || error?.code === 'VALIDATION_ERROR',
    key: 'memberRead.errors.searchFormat',
  },
  {
    matches: (error) => error?.code === 'NETWORK_ERROR',
    key: 'memberRead.errors.network',
  },
];

export function toMemberPresentation(member) {
  if (!member || typeof member !== 'object' || Array.isArray(member)) {
    throw new Error('Member data is invalid.');
  }
  const balanceDue = Number.isSafeInteger(member.balanceDueCents) && member.balanceDueCents >= 0
    ? member.balanceDueCents / 100
    : null;
  return {
    ...member,
    status: getStatus(member),
    daysLeft: getDaysRemaining(member.expiryDate),
    balanceDue,
  };
}

export function memberReadErrorKey(error) {
  return READ_ERRORS.find(({ matches }) => matches(error))?.key || 'memberRead.errors.generic';
}
