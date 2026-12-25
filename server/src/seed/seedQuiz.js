import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../db/connect.js';
import { Quiz } from '../db/models/Quiz.js';
import { Player } from '../db/models/Player.js';
import { Answer } from '../db/models/Answer.js';

export const SAMPLE_9PM_QUIZ = {
  code: '9PM-LIVE',
  title: '9 PM Live Trivia Showdown',
  description:
    '10 seconds per question. Speed + accuracy decide the podium. Stay sharp and watch the clock!',
  scheduledFor: 'Tonight • 9:00 PM',
  questionDurationMs: env.questionDurationMs,
  graceMs: env.answerGraceMs,
  status: 'LOBBY',
  activeQuestionIndex: -1,
  questionStartedAt: null,
  questionExpiresAt: null,
  questions: [
    {
      category: 'Space & Science',
      text: 'Which planet in our solar system rotates on its side at an axial tilt of nearly 98 degrees?',
      options: ['Neptune', 'Uranus', 'Saturn', 'Venus'],
      correctOptionIndex: 1,
      explanation: 'Uranus has a ~97.77° axial tilt, making it appear to roll around the Sun on its side.'
    },
    {
      category: 'Tech & Computing',
      text: 'Which HTTP status code specifically indicates "Too Many Requests" from a rate limiter?',
      options: ['403 Forbidden', '418 I’m a teapot', '429 Too Many Requests', '503 Service Unavailable'],
      correctOptionIndex: 2,
      explanation: 'RFC 6585 defines 429 Too Many Requests for rate-limiting responses.'
    },
    {
      category: 'World Geography',
      text: 'Which city is the only major metropolis spanning two continents (Europe and Asia) across a strait?',
      options: ['Baku', 'Cairo', 'Istanbul', 'Tbilisi'],
      correctOptionIndex: 2,
      explanation: 'Istanbul straddles the Bosphorus Strait between Europe and Asia.'
    },
    {
      category: 'Cinema & Pop Culture',
      text: 'In Christopher Nolan’s "Inception", what object does Dom Cobb use as his personal totem?',
      options: ['A loaded die', 'A spinning top', 'A brass pocket watch', 'A chess knight'],
      correctOptionIndex: 1,
      explanation: 'Cobb uses a pewter spinning top (originally Mal’s) to test whether he is dreaming.'
    },
    {
      category: 'Distributed Systems',
      text: 'Which Redis data structure maintains unique members ordered by floating-point score in O(log N)?',
      options: ['HyperLogLog', 'Sorted Set (ZSET)', 'Stream', 'Bitfield'],
      correctOptionIndex: 1,
      explanation: 'Redis Sorted Sets (ZSET) support O(log N) score updates, ZREVRANK, and ZREVRANGE queries.'
    },
    {
      category: 'History',
      text: 'In what year did Tim Berners-Lee publish the proposal that led to the World Wide Web at CERN?',
      options: ['1984', '1989', '1993', '1996'],
      correctOptionIndex: 1,
      explanation: 'Tim Berners-Lee wrote "Information Management: A Proposal" in March 1989.'
    },
    {
      category: 'Music',
      text: 'How many keys are on a standard full-size modern acoustic piano?',
      options: ['76', '84', '88', '92'],
      correctOptionIndex: 2,
      explanation: 'A standard piano has 88 keys: 52 white keys and 36 black keys.'
    },
    {
      category: 'Speed Round',
      text: 'At 299,792,458 meters per second, roughly how long does light take to travel from the Sun to Earth?',
      options: ['About 8 seconds', 'About 8 minutes', 'About 8 hours', 'About 80 minutes'],
      correctOptionIndex: 1,
      explanation: 'Sunlight takes roughly 8 minutes and 20 seconds (499 seconds) to reach Earth.'
    }
  ]
};

export async function seedDatabase({ resetExisting = true } = {}) {
  const existing = await Quiz.findOne({ code: SAMPLE_9PM_QUIZ.code });
  if (existing) {
    if (resetExisting) {
      await Answer.deleteMany({ quizId: existing._id });
      await Player.deleteMany({ quizId: existing._id });
      Object.assign(existing, SAMPLE_9PM_QUIZ);
      await existing.save();
    }
    return existing;
  }
  return Quiz.create(SAMPLE_9PM_QUIZ);
}

// Run as CLI if executed directly
const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun) {
  connectDB(env.mongodbUri)
    .then(async () => {
      const quiz = await seedDatabase({ resetExisting: true });
      console.log(
        `Seeded quiz "${quiz.title}" (code=${quiz.code}, id=${quiz._id}, questions=${quiz.questions.length})`
      );
      await disconnectDB();
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
