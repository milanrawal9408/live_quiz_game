import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { API_BASE, computeClockOffset, emitWithAck } from '../utils/socket.js';
import {
  clearActiveQuizSession,
  getOrCreatePlayerId,
  getSavedSession,
  resetPlayerId,
  saveSession
} from '../utils/storage.js';
import { throttleLeading } from '../utils/throttle.js';
import { useServerTimer } from '../hooks/useServerTimer.js';
import { CountdownBar } from '../components/CountdownBar.jsx';
import { Leaderboard } from '../components/Leaderboard.jsx';

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function derivePhase(quiz, explicitPhase) {
  if (explicitPhase) return explicitPhase;
  if (quiz?.phase) return quiz.phase;
  switch (quiz?.status) {
    case 'QUESTION_ACTIVE':
      return 'question_active';
    case 'QUESTION_ENDED':
      return 'question_ended';
    case 'FINISHED':
      return 'finished';
    case 'LOBBY':
    default:
      return 'lobby';
  }
}

export function PlayerView({ socket, socketConnected, retryTick = 0 }) {
  const saved = useMemo(() => getSavedSession(), []);
  const [quizCodeInput, setQuizCodeInput] = useState(saved.quizCode || '9PM-LIVE');
  const [nameInput, setNameInput] = useState(saved.playerName || '');
  const [availableQuizzes, setAvailableQuizzes] = useState([]);

  const [sessionState, setSessionState] = useState(null); // full server sync state
  const [activeQuestion, setActiveQuestion] = useState(null);
  const [lastResult, setLastResult] = useState(null);
  const [finalResults, setFinalResults] = useState(null);
  const [leaderboard, setLeaderboard] = useState({ top: [], totalPlayers: 0, myRank: null });
  const [selectedOption, setSelectedOption] = useState(null);
  const [answerAck, setAnswerAck] = useState(null);
  const [personalOutcome, setPersonalOutcome] = useState(null);
  const [answerCount, setAnswerCount] = useState(0);

  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [joining, setJoining] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const submitLockRef = useRef(false);
  const sessionRef = useRef(null);
  sessionRef.current = sessionState;
  const lastSnapshotRef = useRef(null);

  const mergeSyncState = useCallback((data) => {
    if (!data?.ok) return;
    const prevSnap = lastSnapshotRef.current;

    if (Number.isFinite(data.serverNow)) {
      setClockOffsetMs(computeClockOffset(data.serverNow));
    }

    const incomingPhase = derivePhase(data.quiz, data.phase);

    setSessionState((prev) => {
      const base = prev || prevSnap?.sessionState || {};
      const mergedQuiz = {
        ...(base.quiz || {}),
        ...(data.quiz || {}),
        phase: incomingPhase
      };
      const mergedPlayer = {
        ...(base.player || {}),
        ...(data.player || {})
      };
      const nextSession = {
        ...base,
        ...data,
        phase: incomingPhase,
        quiz: mergedQuiz,
        player: mergedPlayer
      };

      if (mergedPlayer.playerId && mergedQuiz.code) {
        saveSession({
          playerId: mergedPlayer.playerId,
          playerName: mergedPlayer.name,
          quizCode: mergedQuiz.code
        });
      }

      lastSnapshotRef.current = {
        ...(lastSnapshotRef.current || {}),
        sessionState: nextSession
      };
      return nextSession;
    });

    setLeaderboard((prev) => {
      const nextLb =
        data.leaderboard && Array.isArray(data.leaderboard.top)
          ? {
              top: data.leaderboard.top,
              totalPlayers: data.leaderboard.totalPlayers ?? prev.totalPlayers ?? 0,
              myRank: data.leaderboard.myRank ?? data.player?.rank ?? prev.myRank ?? null
            }
          : incomingPhase === 'lobby' && data.leaderboard
            ? {
                top: data.leaderboard.top || [],
                totalPlayers: data.leaderboard.totalPlayers ?? 0,
                myRank: data.leaderboard.myRank ?? null
              }
            : prev;
      lastSnapshotRef.current = {
        ...(lastSnapshotRef.current || {}),
        leaderboard: nextLb
      };
      return nextLb;
    });

    if (incomingPhase === 'lobby') {
      setActiveQuestion(null);
      setLastResult(null);
      setFinalResults(null);
      setSelectedOption(null);
      setAnswerAck(null);
      setPersonalOutcome(null);
      lastSnapshotRef.current = {
        ...(lastSnapshotRef.current || {}),
        activeQuestion: null,
        lastResult: null,
        finalResults: null
      };
      return;
    }

    if (incomingPhase === 'question_active') {
      const nextActive =
        data.activeQuestion ||
        (data.question
          ? {
              questionIndex: data.question.questionIndex ?? data.questionIndex ?? 0,
              totalQuestions: data.question.totalQuestions ?? data.totalQuestions ?? 0,
              question: data.question,
              startedAt: data.question.startedAt,
              expiresAt: data.expiresAt ?? data.question.expiresAt,
              durationMs: data.question.durationMs || 10000,
              hasAnswered: Boolean(data.question.hasAnswered),
              selectedOptionIndex: data.question.selectedOptionIndex ?? null
            }
          : null);

      if (nextActive) {
        setActiveQuestion(nextActive);
        setSelectedOption((prevOpt) =>
          nextActive.selectedOptionIndex !== undefined && nextActive.selectedOptionIndex !== null
            ? nextActive.selectedOptionIndex
            : prevOpt
        );
        setAnswerAck((prevAck) =>
          nextActive.hasAnswered
            ? {
                accepted: true,
                selectedOptionIndex: nextActive.selectedOptionIndex
              }
            : prevAck
        );
        lastSnapshotRef.current = {
          ...(lastSnapshotRef.current || {}),
          activeQuestion: nextActive,
          lastResult: null,
          finalResults: null
        };
      }
      setLastResult(null);
      setFinalResults(null);
      setPersonalOutcome(null);
      return;
    }

    if (incomingPhase === 'question_ended') {
      setActiveQuestion(null);
      if (data.lastQuestionResult) {
        setLastResult(data.lastQuestionResult);
        setPersonalOutcome(data.lastQuestionResult.yourAnswer || null);
        if (data.lastQuestionResult.yourAnswer?.selectedOptionIndex !== undefined) {
          setSelectedOption(data.lastQuestionResult.yourAnswer.selectedOptionIndex);
        }
        lastSnapshotRef.current = {
          ...(lastSnapshotRef.current || {}),
          activeQuestion: null,
          lastResult: data.lastQuestionResult,
          finalResults: null
        };
      }
      setFinalResults(null);
      setAnswerAck(null);
      return;
    }

    if (incomingPhase === 'finished') {
      setActiveQuestion(null);
      if (data.lastQuestionResult) {
        setLastResult(data.lastQuestionResult);
        setPersonalOutcome(data.lastQuestionResult.yourAnswer || null);
      }
      const nextFinal =
        data.finalResults ||
        (data.leaderboard
          ? {
              podium: data.podium || data.leaderboard.top?.slice(0, 3) || [],
              leaderboard: data.leaderboard,
              totalQuestions: data.totalQuestions ?? data.quiz?.totalQuestions
            }
          : null);
      if (nextFinal) {
        setFinalResults(nextFinal);
        lastSnapshotRef.current = {
          ...(lastSnapshotRef.current || {}),
          activeQuestion: null,
          finalResults: nextFinal
        };
      }
      setAnswerAck(null);
    }
  }, []);

  // Load available quizzes for quick selection
  useEffect(() => {
    fetch(`${API_BASE}/api/quizzes`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.ok && Array.isArray(data.quizzes)) {
          setAvailableQuizzes(data.quizzes);
        }
      })
      .catch(() => {});
  }, []);

  // Auto-rejoin on initial connect, reconnect, or manual retry when a saved/active session exists
  const attemptAutoRejoin = useCallback(async () => {
    const currentSaved = getSavedSession();
    const fallbackSnap = lastSnapshotRef.current?.sessionState;
    const activeSession = sessionRef.current || fallbackSnap;
    const targetQuizId = activeSession?.quiz?.quizId || null;
    const targetCode = activeSession?.quiz?.code || currentSaved.quizCode;
    const targetPlayerId = activeSession?.player?.playerId || currentSaved.playerId;

    if (!targetPlayerId || (!targetCode && !targetQuizId) || (!currentSaved.playerName && !activeSession)) {
      return;
    }

    const eventName = activeSession ? 'get_room_state' : 'rejoin_quiz';
    const res = await emitWithAck(socket, eventName, {
      quizId: targetQuizId,
      quizCode: targetCode,
      playerId: targetPlayerId
    });

    if (res?.ok) {
      mergeSyncState(res);
      setError('');
    }
  }, [socket, mergeSyncState]);

  useEffect(() => {
    if (!socket) return undefined;

    if (socketConnected) {
      attemptAutoRejoin();
    }

    const onSyncEvent = (payload) => {
      if (payload?.ok) {
        mergeSyncState(payload);
        setError('');
      }
    };

    const onQuestionStarted = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      const nextActive = { ...payload, hasAnswered: false, selectedOptionIndex: null };
      setActiveQuestion(nextActive);
      setLastResult(null);
      setFinalResults(null);
      setSelectedOption(null);
      setAnswerAck(null);
      setPersonalOutcome(null);
      setAnswerCount(0);
      setError('');
      setSessionState((prev) => {
        const base = prev || lastSnapshotRef.current?.sessionState;
        if (!base) return prev;
        const nextSession = {
          ...base,
          phase: 'question_active',
          quiz: {
            ...base.quiz,
            status: 'QUESTION_ACTIVE',
            phase: 'question_active',
            runId: payload.runId || base.quiz.runId,
            autoRun: payload.autoRun || base.quiz.autoRun,
            activeQuestionIndex: payload.questionIndex
          }
        };
        lastSnapshotRef.current = {
          ...(lastSnapshotRef.current || {}),
          sessionState: nextSession,
          activeQuestion: nextActive,
          lastResult: null,
          finalResults: null
        };
        return nextSession;
      });
    };

    const onQuestionEnded = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      setActiveQuestion((prevActive) => {
        setLastResult({
          ...payload,
          question: payload.question || prevActive?.question || null
        });
        return null;
      });
      setSessionState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'QUESTION_ENDED',
                phase: 'question_ended',
                autoRun: payload.autoRun || prev.quiz.autoRun,
                activeQuestionIndex: payload.questionIndex
              }
            }
          : prev
      );
    };

    const onAutoRunUpdated = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      setSessionState((prev) =>
        prev && prev.quiz.quizId === payload.quizId
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                autoRun: payload.autoRun || prev.quiz.autoRun
              }
            }
          : prev
      );
    };

    const onLeaderboardUpdate = (payload) => {
      setLeaderboard((prev) => ({
        ...prev,
        top: payload.top || [],
        totalPlayers: payload.totalPlayers ?? prev.totalPlayers
      }));
    };

    const onPlayerRankUpdate = (payload) => {
      setSessionState((prev) =>
        prev
          ? {
              ...prev,
              player: {
                ...prev.player,
                rank: payload.rank,
                score: payload.score,
                correctCount: payload.correctCount,
                accuracy:
                  payload.accuracy !== undefined
                    ? payload.accuracy
                    : prev.quiz?.totalQuestions > 0
                      ? Math.round(((payload.correctCount || 0) / prev.quiz.totalQuestions) * 100)
                      : 0,
                totalPlayers: payload.totalPlayers
              }
            }
          : prev
      );
      setLeaderboard((prev) => ({
        ...prev,
        myRank: payload.rank,
        totalPlayers: payload.totalPlayers ?? prev.totalPlayers
      }));
      if (payload.lastQuestionOutcome) {
        setPersonalOutcome(payload.lastQuestionOutcome);
      }
    };

    const onLobbyUpdate = (payload) => {
      setLeaderboard((prev) => ({
        ...prev,
        totalPlayers: payload.totalPlayers ?? prev.totalPlayers
      }));
    };

    const onAnswerCountUpdate = (payload) => {
      setAnswerCount(payload.totalVotes || 0);
    };

    const onQuizFinished = (payload) => {
      setActiveQuestion(null);
      if (payload.lastQuestionResult) {
        setLastResult((prev) => prev || payload.lastQuestionResult);
      }
      if (payload.leaderboard) {
        setLeaderboard((prev) => ({
          ...prev,
          top: payload.leaderboard.top || [],
          totalPlayers: payload.leaderboard.totalPlayers ?? prev.totalPlayers
        }));
      }
      const nextFinal = {
        podium: payload.podium || payload.leaderboard?.top?.slice(0, 3) || [],
        leaderboard: payload.leaderboard || { top: [], totalPlayers: 0 },
        totalQuestions: payload.totalQuestions
      };
      setFinalResults(nextFinal);
      setSessionState((prev) => {
        const base = prev || lastSnapshotRef.current?.sessionState;
        if (!base) return prev;
        const nextSession = {
          ...base,
          phase: 'finished',
          quiz: {
            ...base.quiz,
            status: 'FINISHED',
            phase: 'finished',
            autoRun: payload.autoRun || base.quiz.autoRun
          }
        };
        lastSnapshotRef.current = {
          ...(lastSnapshotRef.current || {}),
          sessionState: nextSession,
          activeQuestion: null,
          finalResults: nextFinal
        };
        return nextSession;
      });
    };

    const onQuizReset = (payload) => {
      if (payload.clearPlayers) {
        clearActiveQuizSession();
        lastSnapshotRef.current = null;
        setSessionState(null);
        setActiveQuestion(null);
        setLastResult(null);
        setFinalResults(null);
        return;
      }
      setActiveQuestion(null);
      setLastResult(null);
      setFinalResults(null);
      setSelectedOption(null);
      setAnswerAck(null);
      setPersonalOutcome(null);
      setAnswerCount(0);
      setError('');
      const nextLb = payload.leaderboard || { top: [], totalPlayers: 0, myRank: null };
      setLeaderboard(nextLb);
      setSessionState((prev) => {
        const base = prev || lastSnapshotRef.current?.sessionState;
        if (!base) return prev;
        const nextCode = payload.code || base.quiz.code;
        saveSession({
          playerId: base.player.playerId,
          playerName: base.player.name,
          quizCode: nextCode
        });
        const resetScores = payload.resetScores !== undefined ? payload.resetScores : true;
        const nextSession = {
          ...base,
          phase: 'lobby',
          quiz: {
            ...base.quiz,
            quizId: payload.quizId || base.quiz.quizId,
            code: nextCode,
            title: payload.title || base.quiz.title,
            totalQuestions: payload.totalQuestions ?? base.quiz.totalQuestions,
            runId: payload.runId || base.quiz.runId,
            autoRun: payload.autoRun || base.quiz.autoRun,
            status: 'LOBBY',
            phase: 'lobby',
            activeQuestionIndex: -1
          },
          player: resetScores
            ? { ...base.player, score: 0, correctCount: 0, accuracy: 0, rank: null }
            : base.player
        };
        lastSnapshotRef.current = {
          sessionState: nextSession,
          leaderboard: nextLb,
          activeQuestion: null,
          lastResult: null,
          finalResults: null
        };
        return nextSession;
      });
    };

    socket.on('rejoin_state', onSyncEvent);
    socket.on('room_state', onSyncEvent);
    socket.on('question_started', onQuestionStarted);
    socket.on('question_ended', onQuestionEnded);
    socket.on('auto_run_updated', onAutoRunUpdated);
    socket.on('leaderboard_update', onLeaderboardUpdate);
    socket.on('player_rank_update', onPlayerRankUpdate);
    socket.on('lobby_update', onLobbyUpdate);
    socket.on('answer_count_update', onAnswerCountUpdate);
    socket.on('quiz_finished', onQuizFinished);
    socket.on('quiz_reset', onQuizReset);
    socket.on('new_quiz_started', onQuizReset);

    return () => {
      socket.off('rejoin_state', onSyncEvent);
      socket.off('room_state', onSyncEvent);
      socket.off('question_started', onQuestionStarted);
      socket.off('question_ended', onQuestionEnded);
      socket.off('auto_run_updated', onAutoRunUpdated);
      socket.off('leaderboard_update', onLeaderboardUpdate);
      socket.off('player_rank_update', onPlayerRankUpdate);
      socket.off('lobby_update', onLobbyUpdate);
      socket.off('answer_count_update', onAnswerCountUpdate);
      socket.off('quiz_finished', onQuizFinished);
      socket.off('quiz_reset', onQuizReset);
      socket.off('new_quiz_started', onQuizReset);
    };
  }, [socket, socketConnected, retryTick, attemptAutoRejoin, mergeSyncState]);

  const handleJoin = async (e) => {
    e.preventDefault();
    setError('');
    const trimmedName = nameInput.trim();
    const trimmedCode = quizCodeInput.trim().toUpperCase();

    if (!trimmedName || !trimmedCode) {
      setError('Enter both a room code and your nickname.');
      return;
    }

    setJoining(true);
    const playerId = getOrCreatePlayerId();
    const res = await emitWithAck(socket, 'join_quiz', {
      quizCode: trimmedCode,
      playerId,
      name: trimmedName
    });
    setJoining(false);

    if (!res?.ok) {
      setError(res?.message || 'Unable to join quiz.');
      return;
    }
    mergeSyncState(res);
  };

  const handleLeaveRoom = () => {
    clearActiveQuizSession();
    resetPlayerId();
    lastSnapshotRef.current = null;
    setSessionState(null);
    setActiveQuestion(null);
    setLastResult(null);
    setFinalResults(null);
    setSelectedOption(null);
    setAnswerAck(null);
    setPersonalOutcome(null);
    setError('');
  };

  const effectiveSession = sessionState || lastSnapshotRef.current?.sessionState;
  const effectiveActiveQuestion = activeQuestion || lastSnapshotRef.current?.activeQuestion;
  const effectiveLastResult = lastResult || lastSnapshotRef.current?.lastResult;

  const timer = useServerTimer({
    expiresAt: effectiveActiveQuestion?.expiresAt,
    durationMs: effectiveActiveQuestion?.durationMs || 10000,
    clockOffsetMs,
    active: Boolean(effectiveActiveQuestion)
  });

  const playerAutoRun = effectiveSession?.quiz?.autoRun || {
    enabled: false,
    revealSeconds: 4,
    nextQuestionAt: null
  };
  const isWaitingNextAutoQuestion =
    effectiveSession?.quiz?.status === 'QUESTION_ENDED' &&
    Boolean(playerAutoRun.enabled) &&
    Boolean(playerAutoRun.nextQuestionAt) &&
    !effectiveLastResult?.isLastQuestion;

  const revealTimer = useServerTimer({
    expiresAt: playerAutoRun.nextQuestionAt,
    durationMs: (playerAutoRun.revealSeconds || 4) * 1000,
    clockOffsetMs,
    active: isWaitingNextAutoQuestion
  });

  // Throttled + locked submission to prevent double taps on patchy mobile connections
  const submitOption = useMemo(
    () =>
      throttleLeading(async (optionIndex) => {
        const activeSess = sessionRef.current || lastSnapshotRef.current?.sessionState;
        if (!activeSess || !effectiveActiveQuestion || submitLockRef.current || answerAck) {
          return;
        }
        submitLockRef.current = true;
        setSubmitting(true);
        setSelectedOption(optionIndex);
        setError('');

        const res = await emitWithAck(socket, 'submit_answer', {
          quizId: activeSess.quiz.quizId,
          playerId: activeSess.player.playerId,
          questionIndex: effectiveActiveQuestion.questionIndex,
          selectedOptionIndex: optionIndex
        });

        setSubmitting(false);
        submitLockRef.current = false;

        if (!res?.ok) {
          setError(res?.message || 'Answer rejected.');
          if (res?.code !== 'ALREADY_ANSWERED') {
            setSelectedOption(null);
          } else {
            setAnswerAck({ accepted: true, selectedOptionIndex: optionIndex });
          }
          return;
        }

        setAnswerAck(res);
      }, 350),
    [socket, effectiveActiveQuestion, answerAck]
  );

  // Join Screen
  if (!effectiveSession) {
    return (
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <div>
              <h1 className="card-title-lg">Join the 9 PM Live Quiz</h1>
              <p className="muted card-subtitle">
                10-second server-synced rounds. Fast + accurate answers win the podium.
              </p>
            </div>
            <span className="pill accent">10s Window</span>
          </div>

          <form onSubmit={handleJoin}>
            <div className="field-group">
              <label className="field-label" htmlFor="quiz-code">
                Show Room Code
              </label>
              <input
                id="quiz-code"
                className="input"
                value={quizCodeInput}
                onChange={(e) => setQuizCodeInput(e.target.value.toUpperCase())}
                placeholder="9PM-LIVE"
                maxLength={24}
                required
              />
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="player-name">
                Your Nickname
              </label>
              <input
                id="player-name"
                className="input"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="e.g. TriviaShark"
                maxLength={32}
                required
              />
            </div>

            {error && <p className="error-text">{error}</p>}

            <button type="submit" className="btn btn-primary btn-block" disabled={joining || !socketConnected}>
              {joining ? 'Joining...' : 'Enter Live Show'}
            </button>
          </form>
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">Tonight’s Live Rooms</h2>
            <span className="pill">{availableQuizzes.length} available</span>
          </div>
          {availableQuizzes.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              Run <code>npm run seed</code> to load the default <strong>9PM-LIVE</strong> show, or create one in the Host Panel.
            </p>
          ) : (
            <div className="leaderboard-list">
              {availableQuizzes.map((q) => (
                <button
                  key={q.quizId}
                  type="button"
                  className="option-btn"
                  onClick={() => setQuizCodeInput(q.code)}
                >
                  <div>
                    <div className="option-text">{q.title}</div>
                    <div className="muted" style={{ fontSize: '0.8rem', marginTop: '0.15rem' }}>
                      Code: <strong>{q.code}</strong> • {q.totalQuestions} questions • {q.status}
                    </div>
                  </div>
                  <span className="pill accent">Select</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  const { quiz, player } = effectiveSession;
  const isLocked = Boolean(answerAck) || submitting || timer.isExpired;

  return (
    <div className="grid-2">
      <div className="stack-col">
        <section className="card">
          <div className="card-header">
            <div>
              <span className="pill accent">{quiz.code}</span>
              <h1 className="card-title" style={{ marginTop: '0.45rem', fontSize: '1.18rem' }}>{quiz.title}</h1>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleLeaveRoom}>
              Switch Player
            </button>
          </div>

          <div className="stats-row">
            <div className="stat-box">
              <div className="stat-label">Player</div>
              <div className="stat-value is-name" title={player.name}>{player.name}</div>
            </div>
            <div className="stat-box">
              <div className="stat-label">Score</div>
              <div className="stat-value is-accent">
                {player.score.toLocaleString()}
              </div>
            </div>
            <div className="stat-box">
              <div className="stat-label">Rank</div>
              <div className="stat-value">
                {player.rank ? `#${player.rank}` : '—'}
              </div>
            </div>
          </div>
        </section>

        {/* Lobby State */}
        {quiz.status === 'LOBBY' && (
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Waiting for Host to Start</h2>
              <span className="pill live">{leaderboard.totalPlayers} in lobby</span>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              You’re locked in! Keep this tab open — the first 10-second question will appear simultaneously for every player when the host kicks off the show.
            </p>
          </section>
        )}

        {/* Active 10-Second Question */}
        {quiz.status === 'QUESTION_ACTIVE' && effectiveActiveQuestion && (
          <section className="card">
            <div className="card-header" style={{ marginBottom: '0.4rem' }}>
              <span className="pill accent">
                Question {effectiveActiveQuestion.questionIndex + 1} / {effectiveActiveQuestion.totalQuestions}
              </span>
              <span className="pill">
                {effectiveActiveQuestion.question?.category || 'Trivia'} • {answerCount} answered
              </span>
            </div>

            <CountdownBar
              remainingMs={timer.remainingMs}
              pct={timer.pct}
              secondsLeft={timer.secondsLeft}
            />

            <h2 className="question-text">{effectiveActiveQuestion.question?.text}</h2>

            <div className="options-list">
              {(effectiveActiveQuestion.question?.options || []).map((opt, idx) => {
                const isSelected = selectedOption === idx;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={`option-btn ${isSelected ? 'selected' : ''}`}
                    disabled={isLocked}
                    onClick={() => submitOption(idx)}
                  >
                    <span className="option-left">
                      <span className="option-badge">{OPTION_LETTERS[idx] || idx + 1}</span>
                      <span className="option-text">{opt}</span>
                    </span>
                    {isSelected && <span className="pill accent">Locked</span>}
                  </button>
                );
              })}
            </div>

            {answerAck && (
              <div className="feedback-banner success">
                ✓ Answer locked in {answerAck.responseMs ? `${(answerAck.responseMs / 1000).toFixed(2)}s` : 'time'}! Waiting for the 10s window to close...
              </div>
            )}

            {!answerAck && timer.isExpired && (
              <div className="feedback-banner danger">
                Time’s up! Tallying results and updating leaderboard...
              </div>
            )}

            {error && <p className="error-text">{error}</p>}
          </section>
        )}

        {/* Question Reveal State (also shown above final podium when last question ends) */}
        {(quiz.status === 'QUESTION_ENDED' || quiz.status === 'FINISHED') && effectiveLastResult && (
          <section className="card">
            <div className="card-header">
              <span className="pill">
                Question {effectiveLastResult.questionIndex + 1} / {effectiveLastResult.totalQuestions} Complete
              </span>
              {personalOutcome?.answered ? (
                <span className={`pill ${personalOutcome.isCorrect ? 'live' : 'danger'}`}>
                  {personalOutcome.isCorrect
                    ? `+${personalOutcome.points} pts (${(personalOutcome.responseMs / 1000).toFixed(2)}s)`
                    : 'Incorrect • +0 pts'}
                </span>
              ) : (
                <span className="pill warn">No Answer • +0 pts</span>
              )}
            </div>

            {effectiveLastResult.question?.text && (
              <h2 className="question-text compact">
                {effectiveLastResult.question.text}
              </h2>
            )}

            <div className="options-list">
              {(effectiveLastResult.question?.options || []).map((opt, idx) => {
                const isCorrect = idx === effectiveLastResult.correctOptionIndex;
                const isMine = selectedOption === idx;
                const votes = effectiveLastResult.distribution?.[idx] || 0;
                const pct = effectiveLastResult.totalVotes > 0 ? Math.round((votes / effectiveLastResult.totalVotes) * 100) : 0;

                return (
                  <div
                    key={idx}
                    className={`option-btn ${isCorrect ? 'correct' : isMine ? 'wrong' : ''}`}
                  >
                    <span className="option-left">
                      <span className="option-badge">{OPTION_LETTERS[idx]}</span>
                      <span className="option-text">{opt}</span>
                    </span>
                    <span className={`pill ${isCorrect ? 'live' : ''}`}>
                      {votes} ({pct}%)
                    </span>
                  </div>
                );
              })}
            </div>

            {effectiveLastResult.explanation && (
              <p className="explanation-box">
                💡 {effectiveLastResult.explanation}
              </p>
            )}

            {isWaitingNextAutoQuestion && (
              <div className="waiting-banner" role="status">
                <span>
                  Next question (Q{effectiveLastResult.questionIndex + 2}/{effectiveLastResult.totalQuestions}) starting automatically...
                </span>
                <span className="pill accent">
                  {Math.max(1, Math.ceil(revealTimer.remainingMs / 1000))}s
                </span>
              </div>
            )}
          </section>
        )}

        {/* Final Results & Podium State (only after last question timer expires) */}
        {quiz.status === 'FINISHED' && (() => {
          const totalQs = finalResults?.totalQuestions || quiz.totalQuestions || 0;
          const accuracy =
            player.accuracy !== undefined
              ? player.accuracy
              : totalQs > 0
                ? Math.round(((player.correctCount || 0) / totalQs) * 100)
                : 0;
          const podium = finalResults?.podium || leaderboard.top.slice(0, 3);
          const standings = finalResults?.leaderboard?.top || leaderboard.top;

          return (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title" style={{ fontSize: '1.2rem' }}>🏆 Final Results & Podium</h2>
                <span className="pill live">Show Complete</span>
              </div>

              <div className="stats-row" style={{ marginBottom: '0.9rem' }}>
                <div className="stat-box">
                  <div className="stat-label">Final Rank</div>
                  <div className="stat-value is-accent">
                    {player.rank ? `#${player.rank}` : '—'}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">Total Score</div>
                  <div className="stat-value">{player.score.toLocaleString()}</div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">Accuracy</div>
                  <div className="stat-value">
                    {accuracy}%
                  </div>
                </div>
              </div>

              {podium.length > 0 && (
                <div className="podium-grid">
                  {podium.map((entry, idx) => (
                    <div key={entry.playerId} className={`podium-card ${idx === 0 ? 'first' : ''}`}>
                      <div className="podium-place">
                        {idx === 0 ? '1st Place' : idx === 1 ? '2nd Place' : '3rd Place'}
                      </div>
                      <div className="podium-name" title={entry.name}>
                        {entry.name} {entry.playerId === player.playerId ? '(You)' : ''}
                      </div>
                      <div className="podium-score">{entry.score.toLocaleString()} pts</div>
                      <div className="podium-accuracy">
                        {entry.accuracy !== undefined
                          ? `${entry.accuracy}% accuracy`
                          : `${entry.correctCount || 0}/${totalQs} correct`}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {standings.length > 0 && (
                <div className="leaderboard-list">
                  {standings.map((entry) => {
                    const isMe = entry.playerId === player.playerId;
                    return (
                      <div key={entry.playerId} className={`lb-row ${isMe ? 'me' : ''}`}>
                        <div className="lb-left">
                          <span className={`lb-rank ${entry.rank === 1 ? 'is-first' : ''}`}>#{entry.rank}</span>
                          <span className="lb-name">
                            {entry.name} {isMe ? '(You)' : ''}
                          </span>
                        </div>
                        <div className="lb-score">
                          {entry.score.toLocaleString()} pts
                          {entry.accuracy !== undefined ? ` • ${entry.accuracy}%` : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="waiting-banner" role="status">
                <span>Host is starting a new quiz...</span>
                <span className="pill accent">Stand by</span>
              </div>
            </section>
          );
        })()}
      </div>

      <Leaderboard
        top={leaderboard.top}
        totalPlayers={leaderboard.totalPlayers}
        currentPlayerId={player.playerId}
        myRank={leaderboard.myRank ?? player.rank}
        myScore={player.score}
        title={quiz.status === 'FINISHED' ? 'Final Podium' : 'Live Leaderboard'}
      />
    </div>
  );
}
