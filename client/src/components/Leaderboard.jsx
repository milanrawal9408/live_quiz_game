export function Leaderboard({ top = [], totalPlayers = 0, currentPlayerId, myRank, myScore, title = 'Live Leaderboard' }) {
  const isInTop = currentPlayerId && top.some((p) => p.playerId === currentPlayerId);

  return (
    <section className="card leaderboard-card">
      <div className="card-header">
        <h2 className="card-title">{title}</h2>
        <span className="pill">{totalPlayers} players</span>
      </div>

      {top.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          Waiting for players to score...
        </p>
      ) : (
        <div className="leaderboard-list">
          {top.map((entry) => {
            const isMe = currentPlayerId && entry.playerId === currentPlayerId;
            return (
              <div key={entry.playerId} className={`lb-row ${isMe ? 'me' : ''}`}>
                <div className="lb-left">
                  <span className={`lb-rank ${entry.rank === 1 ? 'is-first' : ''}`}>#{entry.rank}</span>
                  <span className="lb-name">
                    {entry.name} {isMe ? '(You)' : ''}
                  </span>
                </div>
                <div className="lb-score">{entry.score.toLocaleString()} pts</div>
              </div>
            );
          })}

          {currentPlayerId && !isInTop && myRank && (
            <>
              <div className="lb-ellipsis">
                • • •
              </div>
              <div className="lb-row me">
                <div className="lb-left">
                  <span className="lb-rank">#{myRank}</span>
                  <span className="lb-name">Your Rank</span>
                </div>
                <div className="lb-score">{(myScore ?? 0).toLocaleString()} pts</div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
