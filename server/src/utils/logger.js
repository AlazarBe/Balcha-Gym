import { randomUUID } from 'node:crypto';
import pino from 'pino';

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 32;
const MAX_ITEMS = 1000;
const sensitiveKeyFragments = [
  'password',
  'credential',
  'secret',
  'enrollment',
  'csrf',
  'authorization',
  'cookie',
  'token',
  'session',
  'idempotencykey',
  'hash',
  'fingerprint',
  'apikey',
  'mongouri',
  'mongodb',
  'connectionstring',
  'databaseurl',
];

function normalizeKey(key) {
  let decoded = String(key);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (/%[0-9a-f]{2}/i.test(decoded)) return null;
  return decoded.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key) {
  const normalized = normalizeKey(key);
  if (normalized === null) return true;
  return sensitiveKeyFragments.some((fragment) => normalized.includes(fragment));
}

function lineEndIndex(value, start) {
  const newline = value.indexOf('\n', start);
  const carriageReturn = value.indexOf('\r', start);
  if (newline === -1) return carriageReturn === -1 ? value.length : carriageReturn;
  if (carriageReturn === -1) return newline;
  return Math.min(newline, carriageReturn);
}

function structuredValueEnd(value, start) {
  const first = value[start];
  if (first === '"' || first === "'") {
    for (let index = start + 1; index < value.length; index += 1) {
      if (value[index] === '\\') {
        index += 1;
      } else if (value[index] === first) {
        return index + 1;
      }
    }
    return value.length;
  }

  if (first === '{' || first === '[') {
    const closing = [];
    let quote = null;
    for (let index = start; index < value.length; index += 1) {
      const character = value[index];
      if (quote) {
        if (character === '\\') {
          index += 1;
        } else if (character === quote) {
          quote = null;
        }
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '{') {
        closing.push('}');
      } else if (character === '[') {
        closing.push(']');
      } else if (character === '}' || character === ']') {
        if (closing.pop() !== character) return lineEndIndex(value, start);
        if (closing.length === 0) return index + 1;
      }
    }
    return value.length;
  }

  return -1;
}

function assignmentValueEnd(value, start, jsonKey) {
  const structuredEnd = structuredValueEnd(value, start);
  if (structuredEnd !== -1) return structuredEnd;

  const lineEnd = lineEndIndex(value, start);
  if (jsonKey) {
    for (let index = start; index < lineEnd; index += 1) {
      if (value[index] === ',' || value[index] === '}' || value[index] === ']') {
        return index;
      }
    }
    return lineEnd;
  }

  const queryStart = value.lastIndexOf('?', start);
  const queryBoundary = Math.max(
    value.lastIndexOf(' ', start),
    value.lastIndexOf('\t', start),
    value.lastIndexOf('\n', start),
    value.lastIndexOf('\r', start),
  );
  if (queryStart > queryBoundary) {
    for (let index = start; index < lineEnd; index += 1) {
      if (value[index] === '&' || /\s/.test(value[index])) return index;
    }
  }
  return lineEnd;
}

function redactAssignments(value) {
  const pattern = /(['"]?)([a-zA-Z0-9_$%.-]+)\1(\s*[:=]\s*)/g;
  let output = '';
  let copiedThrough = 0;
  let match;

  while ((match = pattern.exec(value)) !== null) {
    if (!isSensitiveKey(match[2])) continue;
    const valueStart = pattern.lastIndex;
    let actualValueStart = valueStart;
    while (/\s/.test(value[actualValueStart] || '') && actualValueStart < value.length) {
      actualValueStart += 1;
    }
    const valueEnd = assignmentValueEnd(value, actualValueStart, Boolean(match[1]));
    const prefix = value.slice(match.index, valueStart);
    const whitespace = value.slice(valueStart, actualValueStart);
    const quote = value[actualValueStart] === '"' || value[actualValueStart] === "'"
      ? value[actualValueStart]
      : '';
    const replacement = quote ? `${quote}${REDACTED}${quote}` : REDACTED;
    output += value.slice(copiedThrough, match.index) + prefix + whitespace + replacement;
    copiedThrough = Math.max(valueEnd, actualValueStart);
    pattern.lastIndex = copiedThrough;
  }

  return output + value.slice(copiedThrough);
}

function sanitizeString(value) {
  let sanitized = value
    .replace(/\b(?:mongodb|mongodb\+srv):\/\/[^/\s?#]*@/gi, (uri) => {
      const schemeEnd = uri.indexOf('//') + 2;
      return `${uri.slice(0, schemeEnd)}${REDACTED}@`;
    })
    .replace(/\b(?:proxy-)?authorization\s*:\s*[^\r\n]*/gi, (header) => {
      const colon = header.indexOf(':');
      return `${header.slice(0, colon + 1)} ${REDACTED}`;
    })
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*/gi, (header) => {
      const colon = header.indexOf(':');
      return `${header.slice(0, colon + 1)} ${REDACTED}`;
    })
    .replace(/\b(?:bearer|basic)\s+\S+/gi, (scheme) => {
      const separator = scheme.search(/\s/);
      return `${scheme.slice(0, separator)} ${REDACTED}`;
    })
    .replace(/\bcookie\s*=\s*[^\r\n]*/gi, (assignment) => {
      const separator = assignment.indexOf('=');
      return `${assignment.slice(0, separator + 1)}${REDACTED}`;
    });

  sanitized = redactAssignments(sanitized);
  return sanitized;
}

function ownDescriptors(value) {
  try {
    return Object.getOwnPropertyDescriptors(value);
  } catch {
    return null;
  }
}

function hasValue(descriptor) {
  return Object.prototype.hasOwnProperty.call(descriptor, 'value');
}

function isNativeError(value) {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isErrorKey(key) {
  const normalized = normalizeKey(key);
  return normalized === 'err' || normalized === 'error' || normalized === 'cause'
    || (normalized !== null && normalized.endsWith('error'));
}

function sanitizeValue(value, seen = new WeakSet(), errorContext = false, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return '[SYMBOL]';
  if (typeof value === 'function') return '[FUNCTION]';
  if (depth >= MAX_DEPTH) return '[MAX_DEPTH]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  const descriptors = ownDescriptors(value);
  if (!descriptors) return '[UNSERIALIZABLE]';

  const nativeError = isNativeError(value);
  const messageDescriptor = descriptors.message;
  const stackDescriptor = descriptors.stack;
  const errorLike = nativeError || (
    messageDescriptor && hasValue(messageDescriptor)
      && stackDescriptor && hasValue(stackDescriptor)
  );
  const redactErrorDetails = errorContext || errorLike;

  if (Array.isArray(value)) {
    const safeArray = [];
    Object.setPrototypeOf(safeArray, null);
    const lengthDescriptor = descriptors.length;
    const length = lengthDescriptor && hasValue(lengthDescriptor)
      ? Math.min(lengthDescriptor.value, MAX_ITEMS)
      : 0;
    let outputIndex = 0;
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[index];
      if (!descriptor) {
        safeArray[outputIndex] = null;
      } else if (!hasValue(descriptor)) {
        safeArray[outputIndex] = '[ACCESSOR]';
      } else {
        safeArray[outputIndex] = sanitizeValue(
          descriptor.value,
          seen,
          redactErrorDetails,
          depth + 1,
        );
      }
      outputIndex += 1;
    }
    if (lengthDescriptor?.value > MAX_ITEMS) safeArray[outputIndex] = '[TRUNCATED]';
    return safeArray;
  }

  const safeObject = Object.create(null);
  if (redactErrorDetails) {
    const nameDescriptor = descriptors.name;
    safeObject.name = nameDescriptor && hasValue(nameDescriptor)
      ? sanitizeValue(nameDescriptor.value, seen, false, depth + 1)
      : 'Error';
    safeObject.message = REDACTED;
  }

  let itemCount = 0;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (key === 'toJSON') continue;
    if (redactErrorDetails && (key === 'name' || key === 'message' || key === 'stack')) continue;
    if (!descriptor.enumerable && !(redactErrorDetails && key === 'cause')) continue;
    if (isSensitiveKey(key)) {
      safeObject[key] = REDACTED;
    } else if (!hasValue(descriptor)) {
      safeObject[key] = '[ACCESSOR]';
    } else {
      safeObject[key] = sanitizeValue(
        descriptor.value,
        seen,
        redactErrorDetails || isErrorKey(key),
        depth + 1,
      );
    }
    itemCount += 1;
    if (itemCount >= MAX_ITEMS) {
      safeObject['[TRUNCATED]'] = true;
      break;
    }
  }
  return safeObject;
}

/**
 * Copies JSON-style data, arrays, and Error details without invoking getters or toJSON.
 * Proxy traps may still run while inspecting descriptors; objects whose descriptors
 * cannot be inspected are replaced with a marker.
 */
export function redactSensitiveValue(value) {
  return sanitizeValue(value);
}

function toPinoBindings(value) {
  const bindings = Object.assign(Object.create(null), value);
  Object.defineProperty(bindings, 'hasOwnProperty', {
    value: Object.prototype.hasOwnProperty,
    enumerable: false,
  });
  return bindings;
}

function safeChildOptions(options) {
  if (options === undefined || options === null) return undefined;
  const descriptors = ownDescriptors(options);
  if (!descriptors) throw new TypeError('Logger child options could not be inspected safely.');

  const safeOptions = {};
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') {
      throw new TypeError('Symbol-keyed logger child options are not supported.');
    }
    const descriptor = descriptors[key];
    if (!hasValue(descriptor)) continue;
    if (key === 'level') {
      if (typeof descriptor.value !== 'string' && typeof descriptor.value !== 'number') {
        throw new TypeError('Logger child level must be a string or number.');
      }
      safeOptions.level = descriptor.value;
    } else if (key === 'msgPrefix') {
      if (typeof descriptor.value !== 'string') {
        throw new TypeError('Logger child message prefix must be a string.');
      }
      safeOptions.msgPrefix = sanitizeString(descriptor.value);
    } else {
      throw new TypeError(`Logger child option "${key}" is not supported by the secure logger.`);
    }
  }
  return safeOptions;
}

function protectChildLoggers(logger) {
  const originalChild = logger.child;
  Object.defineProperty(logger, 'child', {
    configurable: true,
    value(bindings, options) {
      const safeBindings = toPinoBindings(sanitizeValue(bindings ?? Object.create(null)));
      const safeOptions = safeChildOptions(options);
      return protectChildLoggers(originalChild.call(this, safeBindings, safeOptions));
    },
  });
  return logger;
}

export function createLogger(config = {}, destination) {
  const options = {
    level: config.logLevel || 'info',
    serializers: {
      err(value) {
        return value;
      },
    },
    hooks: {
      logMethod(args, method) {
        return method.apply(this, args.map((argument) => sanitizeValue(argument)));
      },
    },
    formatters: {
      bindings(bindings) {
        return toPinoBindings(sanitizeValue(bindings));
      },
      log(object) {
        return sanitizeValue(object);
      },
    },
  };
  const logger = destination === undefined ? pino(options) : pino(options, destination);
  return protectChildLoggers(logger);
}

export function createRequestId() {
  return randomUUID();
}
