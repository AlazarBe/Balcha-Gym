export function normalizeEthiopianPhone(rawPhone) {
  if (typeof rawPhone !== 'string') {
    throw new TypeError('Staff phone must be a string.');
  }
  const digits = rawPhone.trim().replace(/\D/g, '');
  if (!digits) throw new RangeError('A staff phone number is required.');

  let national = digits;
  if (digits.startsWith('00251')) {
    national = digits.slice(5);
  } else if (digits.startsWith('251')) {
    national = digits.slice(3);
  }
  if (national.length === 9 && /^[79]/.test(national)) {
    national = `0${national}`;
  }
  if (!/^0[79]\d{8}$/.test(national)) {
    throw new RangeError('Staff phone must be a valid Ethiopian mobile number.');
  }
  return national;
}

export function normalizeStaffName(name) {
  if (typeof name !== 'string') throw new TypeError('Staff name must be a string.');
  const normalized = name.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!normalized || [...normalized].length > 120) {
    throw new RangeError('Staff name must contain 1 to 120 characters.');
  }
  return normalized.toLocaleLowerCase('en');
}
