import { ThemeToggle } from './ThemeToggle.jsx';

export function Header({ mode, onModeChange, theme, onToggleTheme, connected }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <span className="brand-badge">9 PM Live</span>
          <span className="brand-title">Quiz Showdown</span>
          <span className={`pill ${connected ? 'live-badge' : 'warn'}`}>
            {connected ? (
              <>
                <span className="live-dot" aria-hidden="true" />
                Live
              </>
            ) : (
              '○ Syncing'
            )}
          </span>
        </div>

        <div className="topbar-controls">
          <div className="segmented" role="tablist" aria-label="View mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'player'}
              className={mode === 'player' ? 'active' : ''}
              onClick={() => onModeChange('player')}
            >
              Player
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'host'}
              className={mode === 'host' ? 'active' : ''}
              onClick={() => onModeChange('host')}
            >
              Host Panel
            </button>
          </div>
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        </div>
      </div>
    </header>
  );
}
