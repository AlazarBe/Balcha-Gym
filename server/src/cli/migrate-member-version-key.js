import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { loadConfig } from '../config/env.js';
import { Member } from '../models/member.js';

const MIGRATION_BATCH_SIZE = 500;
const VERSION_FILTER = { __v: { $exists: false } };

function isValidVersion(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function describeInvalidDocument(document) {
  const value = document.__v;
  return {
    id: String(document._id),
    value: value === null ? null : String(value),
    type: value === null ? 'null' : typeof value,
  };
}

async function inspectVersions(collection) {
  const counts = {
    matched: 0,
    missing: 0,
    preserved: 0,
    invalid: 0,
    invalidDocuments: [],
  };
  const cursor = collection.find({}, {
    projection: { _id: 1, __v: 1 },
    batchSize: MIGRATION_BATCH_SIZE,
  });

  for await (const document of cursor) {
    counts.matched += 1;
    if (!Object.prototype.hasOwnProperty.call(document, '__v')) {
      counts.missing += 1;
    } else if (isValidVersion(document.__v)) {
      counts.preserved += 1;
    } else {
      counts.invalid += 1;
      counts.invalidDocuments.push(describeInvalidDocument(document));
    }
  }

  return counts;
}

export async function runMemberVersionMigration({ collection, mode }) {
  if (!collection || typeof collection.find !== 'function' || typeof collection.updateMany !== 'function') {
    throw new TypeError('A MongoDB collection is required.');
  }
  if (mode !== 'dry-run' && mode !== 'apply') {
    throw new TypeError('Migration mode must be "dry-run" or "apply".');
  }

  const before = await inspectVersions(collection);
  let initialized = 0;

  if (mode === 'apply' && before.invalid === 0 && before.missing > 0) {
    const result = await collection.updateMany(VERSION_FILTER, { $set: { __v: 0 } });
    initialized = result.modifiedCount;
  }

  const after = mode === 'apply' ? await inspectVersions(collection) : before;

  return {
    mode,
    matched: before.matched,
    initialized,
    preserved: before.preserved,
    invalid: before.invalid,
    wouldInitialize: before.missing,
    remainingMissing: after.missing,
    remainingInvalid: after.invalid,
    invalidDocuments: before.invalidDocuments,
    remainingInvalidDocuments: after.invalidDocuments,
    verified: after.missing === 0 && after.invalid === 0,
  };
}

function getMode(args) {
  if (args.length !== 1 || (args[0] !== '--dry-run' && args[0] !== '--apply')) {
    throw new Error('Specify exactly one mode: --dry-run or --apply.');
  }
  return args[0] === '--apply' ? 'apply' : 'dry-run';
}

async function runCli(args) {
  const mode = getMode(args);
  if (!process.env.MONGODB_URI?.trim() || !process.env.MONGODB_DB_NAME?.trim()) {
    throw new Error('MONGODB_URI and MONGODB_DB_NAME must be explicitly configured.');
  }

  const config = loadConfig();
  mongoose.set('autoIndex', false);
  await connectDatabase(config);
  try {
    const report = await runMemberVersionMigration({ collection: Member.collection, mode });
    console.log(JSON.stringify(report, null, 2));
    if (mode === 'apply' && !report.verified) {
      process.exitCode = 2;
    }
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error('Member version migration failed:', error);
    process.exitCode = 1;
  });
}
