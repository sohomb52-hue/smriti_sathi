import { storeService } from './storeService';
import {
  calculateHaversineDistanceMeters,
  calculateBearingDegrees,
  degreesToCompassText,
  determineGeofenceStatus,
} from '../utils/geoUtils';
import type { BreadcrumbPoint } from '../types';

export type GpsStatus = 'prompt' | 'requesting' | 'active' | 'denied' | 'unavailable' | 'error';
export type GpsMode = 'live' | 'simulation';

export interface LiveGpsState {
  status: GpsStatus;
  mode: GpsMode;
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  speedKmh: number;
  heading: number | null;
  detectedCity: string | null;
  detectedAddress: string | null;
  errorMessage: string | null;
  lastUpdated: string | null;
  hasAutoSyncedHome: boolean;
}

type GpsListener = (state: LiveGpsState) => void;

class LiveLocationService {
  private state: LiveGpsState = {
    status: 'prompt',
    mode: 'live',
    latitude: null,
    longitude: null,
    accuracy: null,
    speedKmh: 0,
    heading: null,
    detectedCity: null,
    detectedAddress: null,
    errorMessage: null,
    lastUpdated: null,
    hasAutoSyncedHome: false,
  };

  private watchId: number | null = null;
  private listeners: Set<GpsListener> = new Set();
  private isInitialized = false;

  constructor() {
    // Check if user previously saved custom home in localStorage
    if (typeof window !== 'undefined') {
      const savedSynced = localStorage.getItem('carecompass_has_synced_home');
      if (savedSynced === 'true') {
        this.state.hasAutoSyncedHome = true;
      }
    }
  }

  public init() {
    if (this.isInitialized) return;
    this.isInitialized = true;
    this.startTracking();
  }

  public subscribe(listener: GpsListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    this.listeners.forEach((listener) => {
      try {
        listener({ ...this.state });
      } catch (err) {
        console.error('Error in liveLocationService listener:', err);
      }
    });
  }

  public getState(): LiveGpsState {
    return { ...this.state };
  }

  public setMode(mode: GpsMode) {
    this.state.mode = mode;
    storeService.updateCareCompassTelemetry({
      gpsMode: mode,
      isRealtimeGps: mode === 'live',
    });
    this.notify();

    if (mode === 'live' && (!this.watchId || this.state.status !== 'active')) {
      this.startTracking();
    }
  }

  public toggleMode() {
    this.setMode(this.state.mode === 'live' ? 'simulation' : 'live');
  }

  /**
   * Request high-accuracy device location via getCurrentPosition and continuous watchPosition
   */
  public startTracking() {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      this.state.status = 'unavailable';
      this.state.errorMessage = 'Geolocation is not supported by this browser/device.';
      storeService.updateCareCompassTelemetry({
        gpsStatus: 'unavailable',
        gpsErrorMessage: this.state.errorMessage,
        isRealtimeGps: false,
      });
      this.notify();
      return;
    }

    this.state.status = 'requesting';
    this.state.errorMessage = null;
    storeService.updateCareCompassTelemetry({
      gpsStatus: 'requesting',
      gpsMode: this.state.mode,
    });
    this.notify();

    const options: PositionOptions = {
      enableHighAccuracy: true,
      timeout: 15000,
      maximumAge: 0,
    };

    // 1. Immediate acquisition
    navigator.geolocation.getCurrentPosition(
      (position) => this.handlePositionSuccess(position, true),
      (error) => this.handlePositionError(error),
      options
    );

    // 2. Clear prior watch if any
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }

    // 3. Continuous high-accuracy hardware watch
    try {
      this.watchId = navigator.geolocation.watchPosition(
        (position) => this.handlePositionSuccess(position, false),
        (error) => this.handlePositionError(error),
        options
      );
    } catch (err: any) {
      console.warn('Could not attach watchPosition:', err);
    }
  }

  private async handlePositionSuccess(position: GeolocationPosition, isFirstFix = false) {
    const { latitude, longitude, accuracy, speed, heading } = position.coords;
    const nowTime = new Date().toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const speedKmh = speed !== null && !isNaN(speed) ? Math.round(speed * 3.6) : 0;
    const roundedAccuracy = Math.max(1, Math.round(accuracy));

    this.state.status = 'active';
    this.state.latitude = latitude;
    this.state.longitude = longitude;
    this.state.accuracy = roundedAccuracy;
    this.state.speedKmh = speedKmh;
    this.state.heading = heading !== null && !isNaN(heading) ? Math.round(heading) : null;
    this.state.errorMessage = null;
    this.state.lastUpdated = nowTime;

    const currentConfig = storeService.getCareCompassConfig();
    const currentTelemetry = storeService.getCareCompassTelemetry();

    // Check if we should automatically sync Home Base to user's real-world coordinates:
    // When real device GPS is acquired, set BOTH the Live Patient Location AND the initial Home Base coordinates
    // to the user's ACTUAL real-world latitude and longitude.
    const isFallbackGuwahati =
      Math.abs(currentConfig.homeLocation.latitude - 26.1445) < 0.005 &&
      Math.abs(currentConfig.homeLocation.longitude - 91.7362) < 0.005;

    let targetHomeLat = currentConfig.homeLocation.latitude;
    let targetHomeLng = currentConfig.homeLocation.longitude;

    if (!this.state.hasAutoSyncedHome || isFallbackGuwahati) {
      this.state.hasAutoSyncedHome = true;
      if (typeof window !== 'undefined') {
        localStorage.setItem('carecompass_has_synced_home', 'true');
      }

      targetHomeLat = latitude;
      targetHomeLng = longitude;

      // Reverse geocode to get actual user neighborhood and city
      this.reverseGeocodeAndUpdate(latitude, longitude, true);
    }

    if (this.state.mode === 'live') {
      // Calculate distance from Home Base in meters
      const distanceMeters = calculateHaversineDistanceMeters(
        targetHomeLat,
        targetHomeLng,
        latitude,
        longitude
      );

      const bearingDegrees = calculateBearingDegrees(
        targetHomeLat,
        targetHomeLng,
        latitude,
        longitude
      );
      const bearingText = degreesToCompassText(bearingDegrees);

      const geofenceStatus = determineGeofenceStatus(
        distanceMeters,
        currentConfig.safeRadiusMeters || 300,
        currentConfig.alertRadiusMeters || 600
      );

      const movementState =
        speedKmh > 6
          ? 'Wandering'
          : speedKmh > 1
          ? 'Walking'
          : 'Stationary';

      // Record breadcrumb if distance moved > 3 meters or initial
      const currentBreadcrumbs: BreadcrumbPoint[] = currentTelemetry.breadcrumbs || [];
      const lastPoint = currentBreadcrumbs[currentBreadcrumbs.length - 1];
      const shouldAddPoint =
        !lastPoint ||
        calculateHaversineDistanceMeters(lastPoint.latitude, lastPoint.longitude, latitude, longitude) >= 3;

      const newBreadcrumb: BreadcrumbPoint = {
        latitude,
        longitude,
        timestamp: nowTime,
        distanceMeters,
        status: geofenceStatus,
      };

      const updatedBreadcrumbs = shouldAddPoint
        ? [...currentBreadcrumbs, newBreadcrumb].slice(-40)
        : currentBreadcrumbs;

      storeService.updateCareCompassTelemetry({
        latitude,
        longitude,
        accuracy: roundedAccuracy,
        distanceMeters,
        bearingDegrees,
        bearingText,
        geofenceStatus,
        movementState,
        speedKmh,
        isRealtimeGps: true,
        gpsStatus: 'active',
        gpsMode: 'live',
        gpsErrorMessage: undefined,
        detectedCity: this.state.detectedCity || undefined,
        lastUpdated: nowTime,
        breadcrumbs: updatedBreadcrumbs,
      });
    }

    this.notify();
  }

  private handlePositionError(error: GeolocationPositionError) {
    console.warn('Live location acquisition error:', error.code, error.message);
    let userMsg = 'Unable to retrieve location.';
    let status: GpsStatus = 'error';

    switch (error.code) {
      case error.PERMISSION_DENIED:
        status = 'denied';
        userMsg =
          'Location access was denied in browser permissions. Using calibrated fallback coordinates (Guwahati, Assam).';
        break;
      case error.POSITION_UNAVAILABLE:
        status = 'unavailable';
        userMsg = 'GPS satellite position currently unavailable on this device.';
        break;
      case error.TIMEOUT:
        status = 'error';
        userMsg = 'Location request timed out. Retrying high-accuracy fix...';
        break;
      default:
        userMsg = error.message || 'Unknown GPS error';
    }

    this.state.status = status;
    this.state.errorMessage = userMsg;

    storeService.updateCareCompassTelemetry({
      gpsStatus: status,
      gpsErrorMessage: userMsg,
      isRealtimeGps: false,
    });

    this.notify();
  }

  /**
   * 1-Tap: Set current physical location as Home Base
   * Recalculates geofencing boundaries around where the user actually is
   */
  public async setHomeToCurrentLocation(): Promise<{ success: boolean; label?: string; error?: string }> {
    if (this.state.latitude === null || this.state.longitude === null) {
      // Force an immediate fetch
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 0,
          });
        });
        await this.handlePositionSuccess(pos, true);
      } catch (err: any) {
        return {
          success: false,
          error: 'Could not acquire current GPS location. Please allow browser location access.',
        };
      }
    }

    const lat = this.state.latitude!;
    const lng = this.state.longitude!;

    // Reverse geocode to get name
    const addressData = await this.reverseGeocodeAndUpdate(lat, lng, true);
    const label = addressData?.label || `My Current Location (${lat.toFixed(4)}, ${lng.toFixed(4)})`;

    // Recalculate distance to 0m
    storeService.updateCareCompassTelemetry({
      distanceMeters: 0,
      bearingDegrees: 0,
      bearingText: 'At Anchor',
      geofenceStatus: 'SAFE_ZONE',
      lastUpdated: new Date().toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    });

    this.state.hasAutoSyncedHome = true;
    if (typeof window !== 'undefined') {
      localStorage.setItem('carecompass_has_synced_home', 'true');
    }
    this.notify();

    return { success: true, label };
  }

  /**
   * Reverse geocodes coordinates to city, neighborhood, and formatted address
   */
  public async reverseGeocodeAndUpdate(lat: number, lng: number, updateConfigHome = false) {
    try {
      const res = await fetch(`/api/reverse-geocode?lat=${lat}&lng=${lng}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          this.state.detectedCity = data.city;
          this.state.detectedAddress = data.label || data.displayName;

          if (updateConfigHome) {
            storeService.updateCareCompassConfig({
              homeLocation: {
                label: data.label || `Current Home Base (${data.city})`,
                city: data.city || 'Detected City',
                area: data.area || data.road || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
                latitude: lat,
                longitude: lng,
              },
            });
          }

          storeService.updateCareCompassTelemetry({
            detectedCity: data.city,
          });

          this.notify();
          return data;
        }
      }
    } catch (e) {
      console.warn('Reverse geocode lookup failed:', e);
    }

    if (updateConfigHome) {
      storeService.updateCareCompassConfig({
        homeLocation: {
          label: `Home Base (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
          city: 'Local Area',
          area: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
          latitude: lat,
          longitude: lng,
        },
      });
    }
    return null;
  }
}

export const liveLocationService = new LiveLocationService();
