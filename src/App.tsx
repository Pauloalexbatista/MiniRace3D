import React, { Suspense, useEffect, useState, useCallback } from 'react';
import { HomeScreen } from './components/HomeScreen';
import { useRaceClient } from './multiplayer/useRaceClient';
import type { CarClass } from './multiplayer/types';

const TrackEditorMode = React.lazy(() =>
  import('./modes/TrackEditorMode').then((m) => ({ default: m.TrackEditorMode }))
);
const RaceMode = React.lazy(() =>
  import('./modes/RaceMode').then((m) => ({ default: m.RaceMode }))
);

function ModeLoadingFallback() {
  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        background: 'radial-gradient(circle at center, #0f172a 0%, #060a14 100%)',
        color: '#e2e8f0',
        fontFamily: 'Inter, system-ui, sans-serif',
      }}
    >
      <div
        style={{
          width: 42,
          height: 42,
          borderRadius: '50%',
          border: '3px solid rgba(56, 189, 248, 0.25)',
          borderTopColor: '#38bdf8',
          animation: 'spin 0.8s linear infinite',
        }}
      />
      <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.03em' }}>
        A carregar circuito 3D...
      </div>
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

type AppMode = 'home' | 'editor' | 'race';

function readStoredPresenceProfile(): {
  name: string;
  carClass: CarClass;
  primaryColor: string;
  secondaryColor: string;
} {
  try {
    const raw = localStorage.getItem('minirace3d_driver_profile');
    if (raw) {
      const parsed = JSON.parse(raw);
      const cls: CarClass =
        parsed.carClass === 'f1' ||
        parsed.carClass === 'fe' ||
        parsed.carClass === 'gt' ||
        parsed.carClass === 'rally' ||
        parsed.carClass === 'drift'
          ? parsed.carClass
          : 'f1';
      return {
        name: String(parsed.name || 'Piloto').slice(0, 20),
        carClass: cls,
        primaryColor: typeof parsed.primaryColor === 'string' ? parsed.primaryColor : '#e11d48',
        secondaryColor: typeof parsed.secondaryColor === 'string' ? parsed.secondaryColor : '#f8fafc',
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return {
    name: 'Piloto',
    carClass: 'f1',
    primaryColor: '#e11d48',
    secondaryColor: '#f8fafc',
  };
}

function readInitialRoute(): { mode: AppMode; roomCode: string | null } {
  if (typeof window === 'undefined') return { mode: 'home', roomCode: null };
  const params = new URLSearchParams(window.location.search);
  const room = params.get('room')?.trim().toUpperCase() || null;
  const modeParam = params.get('mode')?.toLowerCase();
  if (room) return { mode: 'race', roomCode: room };
  if (modeParam === 'editor') return { mode: 'editor', roomCode: null };
  if (modeParam === 'race') return { mode: 'race', roomCode: null };
  return { mode: 'home', roomCode: null };
}

export default function App() {
  const initial = readInitialRoute();
  const [appMode, setAppMode] = useState<AppMode>(initial.mode);
  const [initialRoomCode, setInitialRoomCode] = useState<string | null>(initial.roomCode);
  const [savedCircuitsCount, setSavedCircuitsCount] = useState<number>(0);

  // Keep live WebSocket session active in HomeScreen and RaceMode
  const raceClient = useRaceClient(appMode !== 'editor');
  const { updatePresence } = raceClient;

  useEffect(() => {
    if (appMode !== 'home') return;
    const prof = readStoredPresenceProfile();
    updatePresence({ ...prof, screen: 'home' });
  }, [appMode, updatePresence]);

  const navigateToMode = useCallback((nextMode: AppMode) => {
    setAppMode(nextMode);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (nextMode === 'home') {
        url.searchParams.delete('mode');
        url.searchParams.delete('room');
      } else {
        url.searchParams.set('mode', nextMode);
        if (nextMode !== 'race') url.searchParams.delete('room');
      }
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  useEffect(() => {
    if (appMode !== 'home') return;
    let cancelled = false;

    async function loadCount() {
      const keys = new Set<string>();
      try {
        const res = await fetch('/api/circuits');
        if (res.ok) {
          const list = await res.json();
          if (Array.isArray(list)) {
            list.forEach((c: any) => {
              if (Array.isArray(c?.controlPoints) && c.controlPoints.length >= 3) {
                const key = String(c.name || c.id || '').trim().toLowerCase();
                if (key) keys.add(key);
              }
            });
          }
        }
      } catch {
        // Fallback below
      }
      try {
        const raw = localStorage.getItem('minirace3d_saved_circuits');
        if (raw) {
          const list = JSON.parse(raw);
          if (Array.isArray(list)) {
            list.forEach((c: any) => {
              if (Array.isArray(c?.controlPoints) && c.controlPoints.length >= 3) {
                const key = String(c.name || c.id || '').trim().toLowerCase();
                if (key) keys.add(key);
              }
            });
          }
        }
      } catch {
        // Ignore storage errors
      }
      if (!cancelled) setSavedCircuitsCount(keys.size);
    }

    loadCount();
    return () => {
      cancelled = true;
    };
  }, [appMode]);

  if (appMode === 'editor') {
    return (
      <Suspense fallback={<ModeLoadingFallback />}>
        <TrackEditorMode
          onBackToHome={() => navigateToMode('home')}
          onGoToRace={() => navigateToMode('race')}
        />
      </Suspense>
    );
  }

  if (appMode === 'race') {
    return (
      <Suspense fallback={<ModeLoadingFallback />}>
        <RaceMode
          raceClient={raceClient}
          initialRoomCode={initialRoomCode}
          onClearInitialRoomCode={() => setInitialRoomCode(null)}
          onBackToHome={() => navigateToMode('home')}
          onGoToEditor={() => navigateToMode('editor')}
        />
      </Suspense>
    );
  }

  return (
    <HomeScreen
      onSelectEditor={() => navigateToMode('editor')}
      onSelectRace={() => navigateToMode('race')}
      savedCircuitsCount={savedCircuitsCount}
      activeRoomsCount={raceClient.rooms.length}
      onlinePlayersCount={raceClient.onlinePlayers.length}
      connectionState={raceClient.connectionState}
    />
  );
}
