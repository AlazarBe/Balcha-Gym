import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { loadConfig } from '../config/env.js';
import { OwnerBootstrapError, bootstrapInitialOwner } from '../services/ownerBootstrap.js';

export function readTerminalLine(prompt, { hidden = false, input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Owner bootstrap requires a terminal with secure hidden-input support.');
  }

  return new Promise((resolve, reject) => {
    const previousRawMode = input.isRaw;
    let value = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      input.off('data', onData);
      try {
        input.setRawMode(previousRawMode);
      } finally {
        input.pause();
      }
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003' || character === '\u0004') {
          finish(new Error('Owner bootstrap cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          output.write('\n');
          finish();
          return;
        }
        if (character === '\u007f' || character === '\b') {
          if (value.length > 0) {
            value = [...value].slice(0, -1).join('');
            if (!hidden) output.write('\b \b');
          }
          continue;
        }
        if (character >= ' ') {
          value += character;
          if (!hidden) output.write(character);
        }
      }
    };

    try {
      input.setRawMode(true);
      input.setEncoding('utf8');
      input.resume();
      input.on('data', onData);
      output.write(prompt);
    } catch (error) {
      finish(error);
    }
  });
}

export async function runOwnerBootstrapCli() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Production bootstrap is disabled until a separately approved procedure exists.');
  }
  if (process.env.NODE_ENV === 'test') {
    throw new Error('Run bootstrap tests against the isolated replica-set fixture, not through this CLI.');
  }
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    throw new Error('Owner bootstrap requires a terminal with secure hidden-input support.');
  }
  if (!process.env.MONGODB_URI?.trim() || !process.env.MONGODB_DB_NAME?.trim()) {
    throw new Error('MONGODB_URI and MONGODB_DB_NAME must be explicitly configured.');
  }

  const config = loadConfig();
  await connectDatabase(config);
  try {
    const name = await readTerminalLine('Owner display name: ');
    const phone = await readTerminalLine('Owner mobile number: ');
    const password = await readTerminalLine('New password (hidden): ', { hidden: true });
    const confirmation = await readTerminalLine('Confirm password (hidden): ', { hidden: true });
    if (password !== confirmation) throw new Error('Passwords do not match.');

    await bootstrapInitialOwner({ name, phone, password });
    process.stdout.write('Initial Owner account created. Sign in through the normal login flow when available.\n');
  } finally {
    await disconnectDatabase();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runOwnerBootstrapCli().catch((error) => {
    if (error instanceof OwnerBootstrapError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(`${error?.message === 'Owner bootstrap cancelled.'
        ? error.message
        : 'Owner bootstrap failed. Check the database and terminal configuration without sharing credentials.'}\n`);
    }
    process.exitCode = 1;
  });
}
