import { useState, useEffect, useCallback } from 'react';
import { liveLocationService, type LiveGpsState, type GpsMode } from '../services/liveLocationService';

export function useLiveLocation() {
  const [gpsState, setGpsState] = useState<LiveGpsState>(() => liveLocationService.getState());

  useEffect(() => {
    // Ensure tracking is initialized on mount
    liveLocationService.init();
    const unsubscribe = liveLocationService.subscribe((newState) => {
      setGpsState(newState);
    });
    return unsubscribe;
  }, []);

  const toggleGpsMode = useCallback(() => {
    liveLocationService.toggleMode();
  }, []);

  const setGpsMode = useCallback((mode: GpsMode) => {
    liveLocationService.setMode(mode);
  }, []);

  const setHomeToCurrentLocation = useCallback(async () => {
    return await liveLocationService.setHomeToCurrentLocation();
  }, []);

  const retryLocation = useCallback(() => {
    liveLocationService.startTracking();
  }, []);

  return {
    ...gpsState,
    toggleGpsMode,
    setGpsMode,
    setHomeToCurrentLocation,
    retryLocation,
  };
}
