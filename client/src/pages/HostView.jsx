import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE, computeClockOffset, emitWithAck } from '../utils/socket.js';
import { getSavedHostSecret, saveHostSecret } from '../utils/storage.js';
import { useServerTimer } from '../hooks/useServerTimer.js';
import { CountdownBar } from '../components/CountdownBar.jsx';
import { Leaderboard } from '../components/Leaderboard.jsx';

const OPTION_LETTERS = ['A', 'B', 'C', 'D'];

export function HostView({ socket, socketConnected, retryTick = 0 }) {
  const [hostSecret, setHostSecret] = useState(() => getSavedHostSecret() || 'host-9pm-secret');
  const [authenticated, setAuthenticated] = useState(false);
  const [quizzes, setQuizzes] = useState([]);
  const [selectedQuizId, setSelectedQuizId] = useState('');
  const [hostState, setHostState] = useState(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // New Quiz & Auto-Run controls
  const [newQuizTargetId, setNewQuizTargetId] = useState('');
  const [newQuizResetScores, setNewQuizResetScores] = useState(true);
  const [preferredAutoRun, setPreferredAutoRun] = useState(true);
  const [revealSeconds, setRevealSeconds] = useState(4);
  const [queuedNewQuiz, setQueuedNewQuiz] = useState(false);

  const queuedNewQuizRef = useRef(false);
  queuedNewQuizRef.current = queuedNewQuiz;
  const newQuizConfigRef = useRef({});
  newQuizConfigRef.current = {
    targetQuizId: newQuizTargetId || selectedQuizId,
    resetScores: newQuizResetScores,
    autoRun: preferredAutoRun,
    revealSeconds,
    hostSecret
  };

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
        if (res.quiz?.autoRun) {
          setRevealSeconds(res.quiz.autoRun.revealSeconds || 4);
          if (res.quiz.status !== 'LOBBY') {
            setPreferredAutoRun(Boolean(res.quiz.autoRun.enabled));
          }
        }
        setError('');
      } else {
        setError(res?.message || 'Failed to sync host room.');
      }
    },
    [socket, socketConnected]
  );

  useEffect(() => {
    if (selectedQuizId) {
      setNewQuizTargetId((prev) => prev || selectedQuizId);
    }
  }, [selectedQuizId]);

  useEffect(() => {
    if (authenticated && selectedQuizId && socketConnected) {
      joinHostRoom(selectedQuizId, hostSecret);
    }
  }, [authenticated, selectedQuizId, socketConnected, retryTick, hostSecret, joinHostRoom]);

  const startNewQuizRound = useCallback(
    async (quizIdOverride = null) => {
      const activeId = quizIdOverride || hostState?.quiz?.quizId || selectedQuizId;
      if (!activeId) return;
      const cfg = newQuizConfigRef.current;
      setBusy(true);
      setError('');
      const eventName = cfg.autoRun ? 'host_start_auto_quiz' : 'host_start_new_quiz';
      const res = await emitWithAck(socket, eventName, {
        quizId: activeId,
        targetQuizId: cfg.targetQuizId || activeId,
        resetScores: cfg.resetScores,
        autoStart: Boolean(cfg.autoRun),
        autoRun: Boolean(cfg.autoRun),
        revealSeconds: cfg.revealSeconds,
        hostSecret: cfg.hostSecret
      });
      setBusy(false);
      if (!res?.ok) {
        setError(res?.message || 'Failed to start quiz round.');
        return;
      }
      if (res.quizId && res.quizId !== selectedQuizId) {
        setSelectedQuizId(res.quizId);
      }
    },
    [socket, hostState?.quiz?.quizId, selectedQuizId]
  );

  const handleToggleAutoRun = async (nextEnabled) => {
    setPreferredAutoRun(nextEnabled);
    if (!hostState?.quiz?.quizId) return;
    setError('');
    const res = await emitWithAck(socket, 'host_set_auto_run', {
      quizId: hostState.quiz.quizId,
      enabled: nextEnabled,
      revealSeconds,
      hostSecret
    });
    if (!res?.ok) {
      setError(res?.message || 'Failed to update Auto-Run setting.');
    }
  };

  const handleRevealSecondsChange = async (nextSec) => {
    setRevealSeconds(nextSec);
    if (!hostState?.quiz?.quizId) return;
    const res = await emitWithAck(socket, 'host_set_auto_run', {
      quizId: hostState.quiz.quizId,
      enabled: activeAutoRunEnabled,
      revealSeconds: nextSec,
      hostSecret
    });
    if (!res?.ok) {
      setError(res?.message || 'Failed to update reveal duration.');
    }
  };

  const startNewQuizRef = useRef(startNewQuizRound);
  startNewQuizRef.current = startNewQuizRound;

  useEffect(() => {
    if (!socket) return undefined;

    const onHostQuestionStarted = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      if (payload.autoRun) {
        setPreferredAutoRun(Boolean(payload.autoRun.enabled));
      }
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'QUESTION_ACTIVE',
                phase: 'question_active',
                runId: payload.runId || prev.quiz.runId,
                autoRun: payload.autoRun || prev.quiz.autoRun,
                activeQuestionIndex: payload.questionIndex,
                questionStartedAt: payload.startedAt,
                questionExpiresAt: payload.expiresAt
              },
              distribution: payload.distribution || [],
              totalVotes: 0,
              finalResults: null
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
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      if (payload.autoRun) {
        setPreferredAutoRun(Boolean(payload.autoRun.enabled));
      }
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: {
                ...prev.quiz,
                status: 'QUESTION_ENDED',
                phase: 'question_ended',
                autoRun: payload.autoRun || prev.quiz.autoRun
              },
              distribution: payload.distribution || prev.distribution,
              totalVotes: payload.totalVotes ?? prev.totalVotes,
              leaderboard: payload.leaderboard || prev.leaderboard
            }
          : prev
      );
      if (queuedNewQuizRef.current && !payload.isLastQuestion) {
        setQueuedNewQuiz(false);
        startNewQuizRef.current(payload.quizId);
      }
    };

    const onAutoRunUpdated = (payload) => {
      setClockOffsetMs(computeClockOffset(payload.serverNow));
      if (payload.autoRun) {
        setPreferredAutoRun(Boolean(payload.autoRun.enabled));
        setRevealSeconds(payload.autoRun.revealSeconds || 4);
      }
      setHostState((prev) =>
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
              quiz: {
                ...prev.quiz,
                status: 'FINISHED',
                phase: 'finished',
                autoRun: payload.autoRun || prev.quiz.autoRun
              },
              leaderboard: payload.leaderboard || prev.leaderboard,
              finalResults: {
                podium: payload.podium || [],
                leaderboard: payload.leaderboard || prev.leaderboard,
                totalQuestions: payload.totalQuestions
              }
            }
          : prev
      );
      if (queuedNewQuizRef.current) {
        setQueuedNewQuiz(false);
        startNewQuizRef.current(payload.quizId);
      }
    };

    const onQuizReset = (payload) => {
      setQueuedNewQuiz(false);
      if (payload.autoRun) {
        setPreferredAutoRun(Boolean(payload.autoRun.enabled));
      }
      setHostState((prev) =>
        prev
          ? {
              ...prev,
              quiz: payload.quiz
                ? payload.quiz
                : {
                    ...prev.quiz,
                    status: 'LOBBY',
                    phase: 'lobby',
                    runId: payload.runId || prev.quiz.runId,
                    autoRun: payload.autoRun || prev.quiz.autoRun,
                    activeQuestionIndex: -1,
                    questionStartedAt: null,
                    questionExpiresAt: null
                  },
              distribution: [],
              totalVotes: 0,
              finalResults: null,
              leaderboard: payload.leaderboard || { top: [], totalPlayers: 0 }
            }
          : prev
      );
      if (payload.quizId) {
        setSelectedQuizId(payload.quizId);
      }
    };

    socket.on('host:question_started', onHostQuestionStarted);
    socket.on('host:answer_progress', onAnswerProgress);
    socket.on('host:question_ended', onHostQuestionEnded);
    socket.on('host:auto_run_updated', onAutoRunUpdated);
    socket.on('lobby_update', onLobbyUpdate);
    socket.on('host:quiz_finished', onQuizFinished);
    socket.on('host:quiz_reset', onQuizReset);
    socket.on('host:new_quiz_started', onQuizReset);

    return () => {
      socket.off('host:question_started', onHostQuestionStarted);
      socket.off('host:answer_progress', onAnswerProgress);
      socket.off('host:question_ended', onHostQuestionEnded);
      socket.off('host:auto_run_updated', onAutoRunUpdated);
      socket.off('lobby_update', onLobbyUpdate);
      socket.off('host:quiz_finished', onQuizFinished);
      socket.off('host:quiz_reset', onQuizReset);
      socket.off('host:new_quiz_started', onQuizReset);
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
  const activeAutoRun = activeQuiz?.autoRun || { enabled: false, revealSeconds: 4, nextQuestionAt: null };
  const activeAutoRunEnabled =
    activeQuiz?.status === 'LOBBY' ? preferredAutoRun : Boolean(activeAutoRun.enabled);

  const timer = useServerTimer({
    expiresAt: activeQuiz?.questionExpiresAt,
    durationMs: activeQuiz?.questionDurationMs || 10000,
    clockOffsetMs,
    active: activeQuiz?.status === 'QUESTION_ACTIVE'
  });

  const isRevealingNext =
    activeQuiz?.status === 'QUESTION_ENDED' &&
    Boolean(activeAutoRun.enabled) &&
    Boolean(activeAutoRun.nextQuestionAt) &&
    activeQuiz.activeQuestionIndex + 1 < (activeQuiz.questions?.length || 0);

  const revealTimer = useServerTimer({
    expiresAt: activeAutoRun.nextQuestionAt,
    durationMs: (activeAutoRun.revealSeconds || 4) * 1000,
    clockOffsetMs,
    active: isRevealingNext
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

  const qNum = activeQuiz?.activeQuestionIndex >= 0 ? activeQuiz.activeQuestionIndex + 1 : 0;
  const totalQs = activeQuiz?.questions?.length || 0;
  const timerWholeSec = Math.max(0, Math.ceil(timer.remainingMs / 1000));
  const revealWholeSec = Math.max(1, Math.ceil(revealTimer.remainingMs / 1000));

  let liveStatusPill = null;
  if (activeQuiz) {
    if (activeQuiz.status === 'QUESTION_ACTIVE' && activeAutoRun.enabled) {
      liveStatusPill = (
        <span className="pill accent">
          AUTO-RUNNING (Q{qNum}/{totalQs} • {timerWholeSec}s left)
        </span>
      );
    } else if (isRevealingNext) {
      liveStatusPill = (
        <span className="pill accent">
          REVEALING LEADERBOARD ({revealWholeSec}s → Q{qNum + 1})
        </span>
      );
    } else if (activeQuiz.status === 'FINISHED') {
      liveStatusPill = <span className="pill live">FINISHED</span>;
    } else if (activeQuiz.status === 'QUESTION_ACTIVE') {
      liveStatusPill = (
        <span className="pill warn">
          MANUAL (Q{qNum}/{totalQs} • {timerWholeSec}s left)
        </span>
      );
    } else if (activeQuiz.status === 'QUESTION_ENDED') {
      liveStatusPill = (
        <span className="pill warn">
          PAUSED ON REVEAL (Q{qNum}/{totalQs})
        </span>
      );
    } else {
      liveStatusPill = (
        <span className="pill">
          LOBBY • {activeAutoRunEnabled ? 'AUTO-RUN ON' : 'MANUAL'}
        </span>
      );
    }
  }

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
              disabled={activeQuiz?.status === 'QUESTION_ACTIVE'}
              onChange={(e) => {
                setSelectedQuizId(e.target.value);
                setNewQuizTargetId(e.target.value);
              }}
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
                  <div className="stat-label">Phase</div>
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

              {isRevealingNext && (
                <CountdownBar
                  remainingMs={revealTimer.remainingMs}
                  pct={revealTimer.pct}
                  secondsLeft={revealTimer.secondsLeft}
                  label={`Revealing Leaderboard → Q${qNum + 1}`}
                />
              )}

              <div className="section-divider" style={{ marginTop: 0, paddingTop: '0.85rem' }}>
                <div className="card-header" style={{ marginBottom: '0.65rem' }}>
                  <h2 className="card-title" style={{ fontSize: '0.98rem' }}>Quiz Flow & Auto-Run</h2>
                  {liveStatusPill}
                </div>

                <div className="control-row">
                  <div className="segmented" role="group" aria-label="Auto-Run Quiz">
                    <button
                      type="button"
                      className={activeAutoRunEnabled ? 'active' : ''}
                      onClick={() => handleToggleAutoRun(true)}
                    >
                      Auto-Run Quiz: ON
                    </button>
                    <button
                      type="button"
                      className={!activeAutoRunEnabled ? 'active' : ''}
                      onClick={() => handleToggleAutoRun(false)}
                    >
                      Auto-Run Quiz: OFF
                    </button>
                  </div>

                  <div className="segmented" role="group" aria-label="Score mode">
                    <button
                      type="button"
                      className={newQuizResetScores ? 'active' : ''}
                      onClick={() => setNewQuizResetScores(true)}
                    >
                      Fresh Scores
                    </button>
                    <button
                      type="button"
                      className={!newQuizResetScores ? 'active' : ''}
                      onClick={() => setNewQuizResetScores(false)}
                    >
                      Carry Scores
                    </button>
                  </div>

                  <label className="toggle-chip" htmlFor="reveal-sec-select">
                    <span>Reveal</span>
                    <select
                      id="reveal-sec-select"
                      value={revealSeconds}
                      onChange={(e) => handleRevealSecondsChange(Number(e.target.value))}
                      style={{ background: 'transparent', border: 0, fontWeight: 800, cursor: 'pointer' }}
                    >
                      <option value={2}>2s</option>
                      <option value={3}>3s</option>
                      <option value={4}>4s</option>
                      <option value={5}>5s</option>
                      <option value={8}>8s</option>
                    </select>
                  </label>

                  {activeQuiz.status === 'QUESTION_ACTIVE' && (
                    <label className={`toggle-chip ${queuedNewQuiz ? 'armed' : ''}`}>
                      <input
                        type="checkbox"
                        checked={queuedNewQuiz}
                        onChange={(e) => setQueuedNewQuiz(e.target.checked)}
                      />
                      <span>
                        {queuedNewQuiz ? 'Queued — restarts at 0.0s' : 'Queue restart after countdown'}
                      </span>
                    </label>
                  )}
                </div>

                {quizzes.length > 1 && (
                  <div className="field-group" style={{ marginBottom: '0.75rem' }}>
                    <label className="field-label" htmlFor="new-quiz-target">
                      Target Quiz for Start / Restart
                    </label>
                    <select
                      id="new-quiz-target"
                      className="select"
                      value={newQuizTargetId || selectedQuizId}
                      disabled={activeQuiz.status === 'QUESTION_ACTIVE'}
                      onChange={(e) => setNewQuizTargetId(e.target.value)}
                    >
                      {quizzes.map((q) => (
                        <option key={q.quizId} value={q.quizId}>
                          {q.code} — {q.title} ({q.questions.length} Qs)
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="actions-row">
                  {activeQuiz.status === 'LOBBY' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || !socketConnected}
                      onClick={() =>
                        activeAutoRunEnabled
                          ? startNewQuizRound()
                          : runHostCommand('host:start_quiz')
                      }
                    >
                      {activeAutoRunEnabled ? '▶ Start Full Quiz' : '▶ Start Show (Q1 Manual)'}
                    </button>
                  )}

                  {activeQuiz.status === 'QUESTION_ACTIVE' && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled
                      >
                        Wait for timer to end ({timer.secondsLeft}s)
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={busy}
                        onClick={() => runHostCommand('host:end_question')}
                      >
                        ■ End Question Early
                      </button>
                    </>
                  )}

                  {(activeQuiz.status === 'QUESTION_ENDED' || activeQuiz.status === 'FINISHED') && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || !socketConnected}
                      onClick={() => startNewQuizRound()}
                    >
                      {activeAutoRunEnabled ? '↻ Restart Full Quiz' : '↻ Start New Quiz'}
                    </button>
                  )}

                  {!activeAutoRunEnabled && activeQuiz.status === 'QUESTION_ENDED' && hasNextQuestion && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => runHostCommand('host:send_question')}
                    >
                      ▶ Next Question (Q{activeQuiz.activeQuestionIndex + 2})
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || activeQuiz.status === 'QUESTION_ACTIVE'}
                    onClick={() => runHostCommand('host:reset_quiz', { clearPlayers: false })}
                  >
                    ↺ Reset Scores
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || activeQuiz.status === 'QUESTION_ACTIVE'}
                    onClick={() => runHostCommand('host:reset_quiz', { clearPlayers: true })}
                  >
                    🗑 Clear All
                  </button>
                </div>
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

        {activeQuiz?.status === 'FINISHED' && (
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">🏆 Final Results & Podium</h2>
              <span className="pill live">Show Complete</span>
            </div>
            {(hostState?.finalResults?.podium || hostState?.leaderboard?.top?.slice(0, 3) || []).length > 0 ? (
              <div className="podium-grid">
                {(hostState?.finalResults?.podium || hostState?.leaderboard?.top?.slice(0, 3) || []).map((entry, idx) => (
                  <div key={entry.playerId} className={`podium-card ${idx === 0 ? 'first' : ''}`}>
                    <div className="podium-place">
                      {idx === 0 ? '1st Place' : idx === 1 ? '2nd Place' : '3rd Place'}
                    </div>
                    <div className="podium-name" title={entry.name}>{entry.name}</div>
                    <div className="podium-score">{entry.score.toLocaleString()} pts</div>
                    <div className="podium-accuracy">
                      {entry.accuracy !== undefined ? `${entry.accuracy}% accuracy` : `${entry.correctCount || 0} correct`}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted" style={{ margin: 0 }}>No players scored in this round.</p>
            )}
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
