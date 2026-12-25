import mongoose from 'mongoose';

const questionSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true },
    category: { type: String, default: 'General', trim: true },
    options: {
      type: [String],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length >= 2 && arr.length <= 6,
        message: 'A question must have between 2 and 6 options.'
      }
    },
    correctOptionIndex: {
      type: Number,
      required: true,
      min: 0
    },
    explanation: { type: String, default: '', trim: true }
  },
  { _id: false }
);

const quizSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true
    },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    scheduledFor: { type: String, default: '9:00 PM Live Show' },
    status: {
      type: String,
      enum: ['LOBBY', 'QUESTION_ACTIVE', 'QUESTION_ENDED', 'FINISHED'],
      default: 'LOBBY',
      index: true
    },
    questionDurationMs: { type: Number, default: 10000, min: 1000 },
    graceMs: { type: Number, default: 0, min: 0 },
    activeQuestionIndex: { type: Number, default: -1 },
    questionStartedAt: { type: Number, default: null },
    questionExpiresAt: { type: Number, default: null },
    runId: { type: String, default: '' },
    autoRun: {
      enabled: { type: Boolean, default: false },
      revealSeconds: { type: Number, default: 4, min: 1, max: 30 },
      nextQuestionAt: { type: Number, default: null }
    },
    questions: { type: [questionSchema], default: [] }
  },
  { timestamps: true }
);

export const Quiz = mongoose.models.Quiz || mongoose.model('Quiz', quizSchema);
