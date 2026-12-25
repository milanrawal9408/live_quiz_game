import { useEffect, useMemo, useState } from 'react';
import { useTheme } from './hooks/useTheme.js';
import { createQuizSocket } from './utils/socket.js';
import { Header } from './components/Header.jsx';
import { ConnectionBanner } from './components/ConnectionBanner.jsx';
import { PlayerView } from './pages/PlayerView.jsx';
import { HostView } from './pages/HostView.jsx';

export default function App() {
  const { theme, toggleTheme } = useTheme();
  const [mode, setMode] = useState('player'); // 'player' | 'host'
  const [connStatus, setConnStatus] = useState(() =>
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'reconnecting'
  ); // 'connected' | 'reconnecting' | 'offline'
  const [retryTick, setRetryTick] = useState(0);

  const socket = useMemo(() => createQuizSocket(), []);

  useEffect(() => {
    const onConnect = () => setConnStatus('connected');
    const onDisconnect = () => setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    const onConnectError = () => setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    const onReconnectAttempt = () => setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    const onOnline = () => {
      setConnStatus('reconnecting');
      if (!socket.connected) socket.connect();
    };
    const onOffline = () => setConnStatus('offline');

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.io.on('reconnect_attempt', onReconnectAttempt);
    socket.io.on('reconnect_error', onConnectError);
    socket.io.on('reconnect', onConnect);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    if (socket.connected) {
      setConnStatus('connected');
    } else {
      setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
      socket.connect();
    }

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.io.off('reconnect_attempt', onReconnectAttempt);
      socket.io.off('reconnect_error', onConnectError);
      socket.io.off('reconnect', onConnect);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      socket.disconnect();
    };
  }, [socket]);

  const handleManualRetry = () => {
    setRetryTick((n) => n + 1);
    if (socket.connected) {
      setConnStatus('connected');
      return;
    }
    setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    socket.connect();
  };

  return (
    <div className="app-shell">
      <Header
        mode={mode}
        onModeChange={setMode}
        theme={theme}
        onToggleTheme={toggleTheme}
        connected={connStatus === 'connected'}
      />

      <main className="main-container">
        <ConnectionBanner status={connStatus} onRetry={handleManualRetry} />

        {mode === 'player' ? (
          <PlayerView
            socket={socket}
            socketConnected={connStatus === 'connected'}
            retryTick={retryTick}
          />
        ) : (
          <HostView
            socket={socket}
            socketConnected={connStatus === 'connected'}
            retryTick={retryTick}
          />
        )}
      </main>
    </div>
  );
}
