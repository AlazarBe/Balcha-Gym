function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError('Canonical JSON strings must contain valid Unicode.');
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw new TypeError('Canonical JSON strings must contain valid Unicode.');
    }
  }
}

function canonicalizeValue(value, activePath = new WeakSet()) {
  if (value === null) return 'null';

  if (typeof value === 'string') {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }

  if (typeof value === 'boolean') return value ? 'true' : 'false';

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Canonical JSON numbers must be finite.');
    }
    return JSON.stringify(value);
  }

  if (typeof value !== 'object') {
    throw new TypeError('Canonical JSON accepts only JSON values.');
  }

  if (activePath.has(value)) {
    throw new TypeError('Canonical JSON values must not contain cyclic references.');
  }
  activePath.add(value);

  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new TypeError('Canonical JSON arrays must use the standard Array prototype.');
      }

      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (
        !lengthDescriptor
        || !Object.hasOwn(lengthDescriptor, 'value')
        || !Number.isSafeInteger(lengthDescriptor.value)
        || lengthDescriptor.value < 0
      ) {
        throw new TypeError('Canonical JSON arrays must have a valid data length.');
      }

      const length = lengthDescriptor.value;
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length !== length + 1) {
        throw new TypeError('Canonical JSON arrays must not contain holes or extra properties.');
      }
      const elements = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor) {
          throw new TypeError('Canonical JSON arrays must not contain holes.');
        }
        if (!Object.hasOwn(descriptor, 'value')) {
          throw new TypeError('Canonical JSON arrays must contain data elements.');
        }
        elements.push(canonicalizeValue(descriptor.value, activePath));
      }
      return `[${elements.join(',')}]`;
    }

    if (Object.getPrototypeOf(value) !== Object.prototype
      && Object.getPrototypeOf(value) !== null) {
      throw new TypeError('Canonical JSON accepts only JSON values.');
    }

    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError('Canonical JSON objects must not contain symbol keys.');
    }

    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => {
      assertWellFormedUnicode(key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        throw new TypeError('Canonical JSON objects must contain data properties.');
      }
      const propertyValue = descriptor.value;
      if (propertyValue === undefined) {
        throw new TypeError('Canonical JSON objects must not contain undefined values.');
      }
      return `${JSON.stringify(key)}:${canonicalizeValue(propertyValue, activePath)}`;
    }).join(',')}}`;
  } finally {
    activePath.delete(value);
  }
}

export function canonicalizeJson(value) {
  return canonicalizeValue(value);
}
