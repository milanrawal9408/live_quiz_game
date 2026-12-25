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
  const [connStatus, setConnStatus] = useState('reconnecting'); // 'connected' | 'reconnecting' | 'offline'

  const socket = useMemo(() => createQuizSocket(), []);

  useEffect(() => {
    const onConnect = () => setConnStatus('connected');
    const onDisconnect = () => setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    const onReconnectAttempt = () => setConnStatus(navigator.onLine ? 'reconnecting' : 'offline');
    const onOnline = () => {
      setConnStatus('reconnecting');
      if (!socket.connected) socket.connect();
    };
    const onOffline = () => setConnStatus('offline');

    if (socket.connected) setConnStatus('connected');

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.io.on('reconnect_attempt', onReconnectAttempt);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.io.off('reconnect_attempt', onReconnectAttempt);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      socket.disconnect();
    };
  }, [socket]);

  const handleManualRetry = () => {
    setConnStatus('reconnecting');
    if (!socket.connected) {
      socket.connect();
    }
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
          <PlayerView socket={socket} socketConnected={connStatus === 'connected'} />
        ) : (
          <HostView socket={socket} socketConnected={connStatus === 'connected'} />
        )}
      </main>
    </div>
  );
}
