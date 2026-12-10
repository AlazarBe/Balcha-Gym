import mongoose from 'mongoose';

const { Schema } = mongoose;

const counterSchema = new Schema({
  key: {
    type: String,
    required: true,
    enum: ['memberId'],
  },
  sequence: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
}, {
  strict: 'throw',
  versionKey: false,
  timestamps: true,
});

counterSchema.index({ key: 1 }, { unique: true, name: 'uniq_counter_key' });

export const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);
