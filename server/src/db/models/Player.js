import mongoose from 'mongoose';

const playerSchema = new mongoose.Schema(
  {
    quizId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Quiz',
      required: true,
      index: true
    },
    playerId: {
      type: String,
      required: true,
      trim: true
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 32
    },
    score: {
      type: Number,
      default: 0,
      min: 0
    },
    correctCount: {
      type: Number,
      default: 0,
      min: 0
    },
    totalResponseMs: {
      type: Number,
      default: 0,
      min: 0
    },
    connected: {
      type: Boolean,
      default: true
    },
    joinedAt: {
      type: Date,
      default: Date.now
    },
    lastSeenAt: {
      type: Date,
      default: Date.now
    }
  },
  { timestamps: true }
);

// Prevent duplicate player records within a quiz
playerSchema.index({ quizId: 1, playerId: 1 }, { unique: true });

// Fast leaderboard query fallback (higher score first, faster total response time breaks ties)
playerSchema.index({ quizId: 1, score: -1, totalResponseMs: 1, joinedAt: 1 });

export const Player = mongoose.models.Player || mongoose.model('Player', playerSchema);
