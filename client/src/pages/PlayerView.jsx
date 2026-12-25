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

export function PlayerView({ socket, socketConnected }) {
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

  const applySyncState = useCallback((data) => {
    if (!data?.ok) return;
    setClockOffsetMs(computeClockOffset(data.serverNow));
    setSessionState(data);
    setLeaderboard(data.leaderboard || { top: [], totalPlayers: 0, myRank: data.player?.rank });

    if (data.activeQuestion) {
      setActiveQuestion(data.activeQuestion);
      setSelectedOption(data.activeQuestion.selectedOptionIndex ?? null);
      setAnswerAck(
        data.activeQuestion.hasAnswered
          ? {
              accepted: true,
              selectedOptionIndex: data.activeQuestion.selectedOptionIndex
            }
          : null
      );
      setLastResult(null);
      setFinalResults(null);
      setPersonalOutcome(null);
    } else {
      setActiveQuestion(null);
      setLastResult(data.lastQuestionResult || null);
      setFinalResults(data.finalResults || null);
      setPersonalOutcome(data.lastQuestionResult?.yourAnswer || null);
      setSelectedOption(data.lastQuestionResult?.yourAnswer?.selectedOptionIndex ?? null);
      setAnswerAck(null);
    }

    saveSession({
      playerId: data.player.playerId,
      playerName: data.player.name,
      quizCode: data.quiz.code
    });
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

  // Auto-rejoin on initial connect or socket reconnect when a saved session exists
  const attemptAutoRejoin = useCallback(async () => {
    const currentSaved = getSavedSession();
    const targetCode = sessionRef.current?.quiz?.code || currentSaved.quizCode;
    const targetPlayerId = sessionRef.current?.player?.playerId || currentSaved.playerId;

    if (!targetCode || !targetPlayerId || (!currentSaved.playerName && !sessionRef.current)) {
      return;
    }

    const res = await emitWithAck(socket, 'rejoin_quiz', {
      quizCode: targetCode,
      playerId: targetPlayerId
    });

    if (res?.ok) {
      applySyncState(res);
      setError('');
    }
  }, [socket, applySyncState]);

  useEffect(() => {
    if (!socket) return undefined;

    if (socketConnected) {
      attemptAutoRejoin();
    }

    const onQuestionStarted = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      setActiveQuestion({ ...payload, hasAnswered: false, selectedOptionIndex: null });
      setLastResult(null);
      setFinalResults(null);
      setSelectedOption(null);
      setAnswerAck(null);
      setPersonalOutcome(null);
      setAnswerCount(0);
      setError('');
      setSessionState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'QUESTION_ACTIVE',
                phase: 'question_active',
                activeQuestionIndex: payload.questionIndex
              }
            }
          : prev
      );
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
                activeQuestionIndex: payload.questionIndex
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
      setFinalResults({
        podium: payload.podium || payload.leaderboard?.top?.slice(0, 3) || [],
        leaderboard: payload.leaderboard || { top: [], totalPlayers: 0 },
        totalQuestions: payload.totalQuestions
      });
      setSessionState((prev) =>
        prev ? { ...prev, quiz: { ...prev.quiz, status: 'FINISHED', phase: 'finished' } } : prev
      );
    };

    const onQuizReset = (payload) => {
      if (payload.clearPlayers) {
        clearActiveQuizSession();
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
      setLeaderboard(payload.leaderboard || { top: [], totalPlayers: 0, myRank: null });
      setSessionState((prev) => {
        if (!prev) return prev;
        const nextCode = payload.code || prev.quiz.code;
        saveSession({
          playerId: prev.player.playerId,
          playerName: prev.player.name,
          quizCode: nextCode
        });
        const resetScores = payload.resetScores !== undefined ? payload.resetScores : true;
        return {
          ...prev,
          quiz: {
            ...prev.quiz,
            quizId: payload.quizId || prev.quiz.quizId,
            code: nextCode,
            title: payload.title || prev.quiz.title,
            totalQuestions: payload.totalQuestions ?? prev.quiz.totalQuestions,
            status: 'LOBBY',
            phase: 'lobby',
            activeQuestionIndex: -1
          },
          player: resetScores
            ? { ...prev.player, score: 0, correctCount: 0, accuracy: 0, rank: null }
            : prev.player
        };
      });
    };

    socket.on('question_started', onQuestionStarted);
    socket.on('question_ended', onQuestionEnded);
    socket.on('leaderboard_update', onLeaderboardUpdate);
    socket.on('player_rank_update', onPlayerRankUpdate);
    socket.on('lobby_update', onLobbyUpdate);
    socket.on('answer_count_update', onAnswerCountUpdate);
    socket.on('quiz_finished', onQuizFinished);
    socket.on('quiz_reset', onQuizReset);
    socket.on('new_quiz_started', onQuizReset);

    return () => {
      socket.off('question_started', onQuestionStarted);
      socket.off('question_ended', onQuestionEnded);
      socket.off('leaderboard_update', onLeaderboardUpdate);
      socket.off('player_rank_update', onPlayerRankUpdate);
      socket.off('lobby_update', onLobbyUpdate);
      socket.off('answer_count_update', onAnswerCountUpdate);
      socket.off('quiz_finished', onQuizFinished);
      socket.off('quiz_reset', onQuizReset);
      socket.off('new_quiz_started', onQuizReset);
    };
  }, [socket, socketConnected, attemptAutoRejoin]);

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
    applySyncState(res);
  };

  const handleLeaveRoom = () => {
    clearActiveQuizSession();
    resetPlayerId();
    setSessionState(null);
    setActiveQuestion(null);
    setLastResult(null);
    setSelectedOption(null);
    setAnswerAck(null);
    setPersonalOutcome(null);
    setError('');
  };

  const timer = useServerTimer({
    expiresAt: activeQuestion?.expiresAt,
    durationMs: activeQuestion?.durationMs || 10000,
    clockOffsetMs,
    active: Boolean(activeQuestion)
  });

  // Throttled + locked submission to prevent double taps on patchy mobile connections
  const submitOption = useMemo(
    () =>
      throttleLeading(async (optionIndex) => {
        if (!sessionRef.current || !activeQuestion || submitLockRef.current || answerAck) {
          return;
        }
        submitLockRef.current = true;
        setSubmitting(true);
        setSelectedOption(optionIndex);
        setError('');

        const res = await emitWithAck(socket, 'submit_answer', {
          quizId: sessionRef.current.quiz.quizId,
          playerId: sessionRef.current.player.playerId,
          questionIndex: activeQuestion.questionIndex,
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
    [socket, activeQuestion, answerAck]
  );

  // Join Screen
  if (!sessionState) {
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

  const { quiz, player } = sessionState;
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
        {quiz.status === 'QUESTION_ACTIVE' && activeQuestion && (
          <section className="card">
            <div className="card-header" style={{ marginBottom: '0.4rem' }}>
              <span className="pill accent">
                Question {activeQuestion.questionIndex + 1} / {activeQuestion.totalQuestions}
              </span>
              <span className="pill">
                {activeQuestion.question?.category || 'Trivia'} • {answerCount} answered
              </span>
            </div>

            <CountdownBar
              remainingMs={timer.remainingMs}
              pct={timer.pct}
              secondsLeft={timer.secondsLeft}
            />

            <h2 className="question-text">{activeQuestion.question?.text}</h2>

            <div className="options-list">
              {(activeQuestion.question?.options || []).map((opt, idx) => {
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
        {(quiz.status === 'QUESTION_ENDED' || quiz.status === 'FINISHED') && lastResult && (
          <section className="card">
            <div className="card-header">
              <span className="pill">
                Question {lastResult.questionIndex + 1} / {lastResult.totalQuestions} Complete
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

            {lastResult.question?.text && (
              <h2 className="question-text compact">
                {lastResult.question.text}
              </h2>
            )}

            <div className="options-list">
              {(lastResult.question?.options || []).map((opt, idx) => {
                const isCorrect = idx === lastResult.correctOptionIndex;
                const isMine = selectedOption === idx;
                const votes = lastResult.distribution?.[idx] || 0;
                const pct = lastResult.totalVotes > 0 ? Math.round((votes / lastResult.totalVotes) * 100) : 0;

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

            {lastResult.explanation && (
              <p className="explanation-box">
                💡 {lastResult.explanation}
              </p>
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
