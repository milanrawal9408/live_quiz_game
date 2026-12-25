export function CountdownBar({ remainingMs, pct, secondsLeft, label = 'Time Remaining' }) {
  const urgent = remainingMs <= 3000;
  return (
    <div className="timer-wrap">
      <div className="timer-meta">
        <span>{label}</span>
        <span className={`timer-seconds ${urgent ? 'urgent' : ''}`}>
          {secondsLeft}s
        </span>
      </div>
      <div className="timer-track" aria-label="Question countdown">
        <div
          className={`timer-fill ${urgent ? 'urgent' : ''}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
