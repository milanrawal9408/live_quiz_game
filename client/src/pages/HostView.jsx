import { useCallback, useEffect, useState } from 'react';
import { API_BASE, computeClockOffset, emitWithAck } from '../utils/socket.js';
import { getSavedHostSecret, saveHostSecret } from '../utils/storage.js';
import { useServerTimer } from '../hooks/useServerTimer.js';
import { CountdownBar } from '../components/CountdownBar.jsx';
import { Leaderboard } from '../components/Leaderboard.jsx';

const OPTION_LETTERS = ['A', 'B', 'C', 'D'];

export function HostView({ socket, socketConnected }) {
  const [hostSecret, setHostSecret] = useState(() => getSavedHostSecret() || 'host-9pm-secret');
  const [authenticated, setAuthenticated] = useState(false);
  const [quizzes, setQuizzes] = useState([]);
  const [selectedQuizId, setSelectedQuizId] = useState('');
  const [hostState, setHostState] = useState(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Quick Create Quiz form state
  const [showCreate, setShowCreate] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newQuestionsJson, setNewQuestionsJson] = useState(
    JSON.stringify(
      [
        {
          category: 'Warmup',
          text: 'Which protocol enables full-duplex real-time WebSocket communication over TCP?',
          options: ['FTP', 'WebSocket', 'SMTP', 'DNS'],
          correctOptionIndex: 1,
          explanation: 'WebSocket upgrades an HTTP/1.1 connection to full-duplex bidirectional frames.'
        },
        {
          category: 'Speed',
          text: 'What is the server-authoritative answer window in this live quiz?',
          options: ['5 seconds', '10 seconds', '30 seconds', '60 seconds'],
          correctOptionIndex: 1,
          explanation: 'Every player shares the same 10-second server deadline.'
        }
      ],
      null,
      2
    )
  );

  const loadQuizzes = useCallback(async (secret) => {
    const res = await fetch(`${API_BASE}/api/host/quizzes`, {
      headers: { 'x-host-secret': secret }
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.message || 'Host authentication failed.');
    }
    setQuizzes(data.quizzes || []);
    setAuthenticated(true);
    saveHostSecret(secret);
    if (data.quizzes?.length > 0) {
      setSelectedQuizId((prev) => prev || data.quizzes[0].quizId);
    }
  }, []);

  const joinHostRoom = useCallback(
    async (quizId, secret) => {
      if (!quizId || !socketConnected) return;
      const res = await emitWithAck(socket, 'host:join', { quizId, hostSecret: secret });
      if (res?.ok) {
        setClockOffsetMs(computeClockOffset(res.serverNow));
        setHostState(res);
        setError('');
      } else {
        setError(res?.message || 'Failed to sync host room.');
      }
    },
    [socket, socketConnected]
  );

  useEffect(() => {
    if (authenticated && selectedQuizId && socketConnected) {
      joinHostRoom(selectedQuizId, hostSecret);
    }
  }, [authenticated, selectedQuizId, socketConnected, hostSecret, joinHostRoom]);

  useEffect(() => {
    if (!socket) return undefined;

    const onHostQuestionStarted = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'QUESTION_ACTIVE',
                activeQuestionIndex: payload.questionIndex,
                questionStartedAt: payload.startedAt,
                questionExpiresAt: payload.expiresAt
              },
              distribution: payload.distribution || [],
              totalVotes: 0
            }
          : prev
      );
    };

    const onAnswerProgress = (payload) => {
      setHostState((prev) =>
        prev && prev.quiz.quizId === payload.quizId
          ? {
              ...prev,
              distribution: payload.distribution || prev.distribution,
              totalVotes: payload.totalVotes ?? prev.totalVotes
            }
          : prev
      );
    };

    const onHostQuestionEnded = (payload) => {
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: { ...prev.quiz, status: 'QUESTION_ENDED' },
              distribution: payload.distribution || prev.distribution,
              totalVotes: payload.totalVotes ?? prev.totalVotes,
              leaderboard: payload.leaderboard || prev.leaderboard
            }
          : prev
      );
    };

    const onLobbyUpdate = (payload) => {
      setHostState((prev) =>
        prev && prev.quiz.quizId === payload.quizId
          ? {
              ...prev,
              leaderboard: {
                ...prev.leaderboard,
                totalPlayers: payload.totalPlayers ?? prev.leaderboard?.totalPlayers ?? 0
              }
            }
          : prev
      );
    };

    const onQuizFinished = (payload) => {
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: { ...prev.quiz, status: 'FINISHED' },
              leaderboard: payload.leaderboard || prev.leaderboard
            }
          : prev
      );
    };

    const onQuizReset = (payload) => {
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'LOBBY',
                activeQuestionIndex: -1,
                questionStartedAt: null,
                questionExpiresAt: null
              },
              distribution: [],
              totalVotes: 0,
              leaderboard: payload.leaderboard || { top: [], totalPlayers: 0 }
            }
          : prev
      );
    };

    socket.on('host:question_started', onHostQuestionStarted);
    socket.on('host:answer_progress', onAnswerProgress);
    socket.on('host:question_ended', onHostQuestionEnded);
    socket.on('lobby_update', onLobbyUpdate);
    socket.on('host:quiz_finished', onQuizFinished);
    socket.on('host:quiz_reset', onQuizReset);

    return () => {
      socket.off('host:question_started', onHostQuestionStarted);
      socket.off('host:answer_progress', onAnswerProgress);
      socket.off('host:question_ended', onHostQuestionEnded);
      socket.off('lobby_update', onLobbyUpdate);
      socket.off('host:quiz_finished', onQuizFinished);
      socket.off('host:quiz_reset', onQuizReset);
    };
  }, [socket]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await loadQuizzes(hostSecret.trim());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const runHostCommand = async (event, extraPayload = {}) => {
    if (!hostState?.quiz?.quizId) return;
    setBusy(true);
    setError('');
    const res = await emitWithAck(socket, event, {
      quizId: hostState.quiz.quizId,
      hostSecret,
      ...extraPayload
    });
    setBusy(false);
    if (!res?.ok) {
      setError(res?.message || 'Host command failed.');
    }
  };

  const handleCreateQuiz = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const parsedQuestions = JSON.parse(newQuestionsJson);
      const res = await fetch(`${API_BASE}/api/host/quizzes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-host-secret': hostSecret
        },
        body: JSON.stringify({
          code: newCode.trim().toUpperCase(),
          title: newTitle.trim(),
          questions: parsedQuestions
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.message || 'Failed to create quiz.');
      }
      await loadQuizzes(hostSecret);
      setSelectedQuizId(data.quiz.quizId);
      setShowCreate(false);
      setNewCode('');
      setNewTitle('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const activeQuiz = hostState?.quiz;
  const timer = useServerTimer({
    expiresAt: activeQuiz?.questionExpiresAt,
    durationMs: activeQuiz?.questionDurationMs || 10000,
    clockOffsetMs,
    active: activeQuiz?.status === 'QUESTION_ACTIVE'
  });

  if (!authenticated) {
    return (
      <section className="card auth-card">
        <div className="card-header">
          <h1 className="card-title-lg" style={{ fontSize: '1.25rem' }}>Host Control Panel</h1>
          <span className="pill accent">Protected</span>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>
          Enter your <code>HOST_SECRET</code> to start the 9 PM show and push questions live. (Default dev secret: <code>host-9pm-secret</code>)
        </p>
        <form onSubmit={handleLogin}>
          <div className="field-group">
            <label className="field-label" htmlFor="host-secret">
              Host Secret
            </label>
            <input
              id="host-secret"
              type="password"
              className="input"
              value={hostSecret}
              onChange={(e) => setHostSecret(e.target.value)}
              required
            />
          </div>
          {error && <p className="error-text">{error}</p>}
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            {busy ? 'Verifying...' : 'Unlock Host Controls'}
          </button>
        </form>
      </section>
    );
  }

  const currentQuestion =
    activeQuiz && activeQuiz.activeQuestionIndex >= 0
      ? activeQuiz.questions[activeQuiz.activeQuestionIndex]
      : null;

  const hasNextQuestion =
    activeQuiz && activeQuiz.activeQuestionIndex + 1 < activeQuiz.questions.length;

  return (
    <div className="grid-2">
      <div className="stack-col">
        <section className="card">
          <div className="card-header">
            <div>
              <h1 className="card-title" style={{ fontSize: '1.2rem' }}>Host Broadcast Deck</h1>
              <p className="muted card-subtitle">
                Store: <code>{hostState?.storeMode || 'memory'}</code> • 10s server-authoritative window
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? 'Close Builder' : '+ New Quiz'}
            </button>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="quiz-select">
              Active Quiz Show
            </label>
            <select
              id="quiz-select"
              className="select"
              value={selectedQuizId}
              onChange={(e) => setSelectedQuizId(e.target.value)}
            >
              {quizzes.map((q) => (
                <option key={q.quizId} value={q.quizId}>
                  {q.code} — {q.title} ({q.questions.length} Qs)
                </option>
              ))}
            </select>
          </div>

          {activeQuiz && (
            <>
              <div className="stats-row" style={{ marginBottom: '0.9rem' }}>
                <div className="stat-box">
                  <div className="stat-label">Status</div>
                  <div className="stat-value is-status">{activeQuiz.status}</div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">Question</div>
                  <div className="stat-value">
                    {activeQuiz.activeQuestionIndex >= 0 ? activeQuiz.activeQuestionIndex + 1 : 0}/
                    {activeQuiz.questions.length}
                  </div>
                </div>
                <div className="stat-box">
                  <div className="stat-label">Players</div>
                  <div className="stat-value is-accent">{hostState?.leaderboard?.totalPlayers || 0}</div>
                </div>
              </div>

              {activeQuiz.status === 'QUESTION_ACTIVE' && (
                <CountdownBar
                  remainingMs={timer.remainingMs}
                  pct={timer.pct}
                  secondsLeft={timer.secondsLeft}
                  label="Live Window"
                />
              )}

              <div className="actions-row">
                {activeQuiz.status === 'LOBBY' && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !socketConnected}
                    onClick={() => runHostCommand('host:start_quiz')}
                  >
                    ▶ Start Show (Send Q1)
                  </button>
                )}

                {activeQuiz.status === 'QUESTION_ACTIVE' && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => runHostCommand('host:end_question')}
                  >
                    ■ End Question Early
                  </button>
                )}

                {activeQuiz.status === 'QUESTION_ENDED' && hasNextQuestion && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => runHostCommand('host:send_question')}
                  >
                    ▶ Send Question {activeQuiz.activeQuestionIndex + 2}
                  </button>
                )}

                {activeQuiz.status === 'QUESTION_ENDED' && !hasNextQuestion && (
                  <button
                    type="button"
                    className="btn btn-success"
                    disabled={busy}
                    onClick={() => runHostCommand('host:finish_quiz')}
                  >
                    🏆 Finish Show & Reveal Podium
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => runHostCommand('host:reset_quiz', { clearPlayers: false })}
                >
                  ↺ Reset Scores
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => runHostCommand('host:reset_quiz', { clearPlayers: true })}
                >
                  🗑 Clear All
                </button>
              </div>
            </>
          )}

          {error && <p className="error-text">{error}</p>}
        </section>

        {showCreate && (
          <section className="card">
            <h2 className="card-title" style={{ marginBottom: '0.9rem' }}>Create Custom Quiz</h2>
            <form onSubmit={handleCreateQuiz}>
              <div className="field-group">
                <label className="field-label" htmlFor="new-code">Room Code</label>
                <input
                  id="new-code"
                  className="input"
                  value={newCode}
                  onChange={(e) => setNewCode(e.target.value.toUpperCase())}
                  placeholder="FRIDAY-9PM"
                  required
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="new-title">Title</label>
                <input
                  id="new-title"
                  className="input"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Friday Night Tech Showdown"
                  required
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="new-qs">Questions JSON</label>
                <textarea
                  id="new-qs"
                  className="textarea code-textarea"
                  rows={8}
                  value={newQuestionsJson}
                  onChange={(e) => setNewQuestionsJson(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Save Quiz
              </button>
            </form>
          </section>
        )}

        {currentQuestion && (
          <section className="card">
            <div className="card-header">
              <span className="pill accent">
                Q{activeQuiz.activeQuestionIndex + 1} Live Distribution
              </span>
              <span className="pill">{hostState?.totalVotes || 0} votes</span>
            </div>
            <p className="question-text compact" style={{ marginTop: 0 }}>{currentQuestion.text}</p>
            <div className="dist-bar-wrap">
              {currentQuestion.options.map((opt, idx) => {
                const count = hostState?.distribution?.[idx] || 0;
                const total = hostState?.totalVotes || 0;
                const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                const isCorrect = idx === currentQuestion.correctOptionIndex;
                return (
                  <div key={idx}>
                    <div className="dist-header">
                      <span>
                        <strong>{OPTION_LETTERS[idx] || idx + 1}.</strong> {opt} {isCorrect ? '✓' : ''}
                      </span>
                      <span className="dist-stats">{count} ({pct}%)</span>
                    </div>
                    <div className="dist-track">
                      <div
                        className={`dist-fill ${isCorrect ? 'correct' : ''}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      <Leaderboard
        top={hostState?.leaderboard?.top || []}
        totalPlayers={hostState?.leaderboard?.totalPlayers || 0}
        title="Host Live Leaderboard"
      />
    </div>
  );
}
