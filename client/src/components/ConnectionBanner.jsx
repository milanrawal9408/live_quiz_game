export function ConnectionBanner({ status, onRetry }) {
  if (status === 'connected') return null;

  const isOffline = status === 'offline';
  return (
    <div className={`conn-banner ${isOffline ? 'offline' : 'reconnecting'}`} role="status">
      <span>
        {isOffline
          ? 'Network offline. Your session & score are saved — we will auto-rejoin when back online.'
          : 'Reconnecting to live show server...'}
      </span>
      {onRetry && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
