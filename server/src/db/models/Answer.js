import mongoose from 'mongoose';

const answerSchema = new mongoose.Schema(
  {
    quizId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Quiz',
      required: true
    },
    questionIndex: {
      type: Number,
      required: true,
      min: 0
    },
    playerId: {
      type: String,
      required: true,
      trim: true
    },
    selectedOptionIndex: {
      type: Number,
      required: true,
      min: 0
    },
    isCorrect: {
      type: Boolean,
      required: true
    },
    points: {
      type: Number,
      required: true,
      min: 0
    },
    responseMs: {
      type: Number,
      required: true,
      min: 0
    },
    submittedAt: {
      type: Number,
      required: true
    }
  },
  { timestamps: true }
);

// Hard database-level guarantee: no player can answer twice for the same question
answerSchema.index({ quizId: 1, questionIndex: 1, playerId: 1 }, { unique: true });
answerSchema.index({ quizId: 1, questionIndex: 1, selectedOptionIndex: 1 });

export const Answer = mongoose.models.Answer || mongoose.model('Answer', answerSchema);
