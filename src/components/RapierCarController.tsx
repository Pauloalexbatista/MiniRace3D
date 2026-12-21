import React, { useRef, useEffect, useMemo, useCallback } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { RigidBody, CuboidCollider, useRapier, useBeforePhysicsStep, RapierRigidBody, CollisionEnterPayload } from '@react-three/rapier';
import { SplineNode, RoadBranch, PitStopZonePoint, computePitStopZones, computeElectricTrackZones, buildSplineArcSampler, computeGridSlotPose } from '../tracks';
import { bermaWidth } from '../trackCorridor';
import { SurfaceType, SpeedPreset } from '../physics';
import { Car3D, CarClass } from './Car3D';
import { publishTelemetry, TelemetryData, PitStopStatus, RaceStartPhase, CornerWarningLevel, registerStartCountdownHandler, liveCarMotion } from '../telemetryStore';
import { carSoundEngine, toggleAudioMuted } from '../soundEngine';
import { CarParticles3D, ParticleEmitterApi } from './CarParticles3D';
import type { LocalCarNetSample } from '../multiplayer/types';
import { pollGamepadDrivingInput } from '../gamepadInput';
import {
  OUTDOOR_CHASE_BACK,
  OUTDOOR_CHASE_HEIGHT,
  TUNNEL_BACK,
  TUNNEL_HEIGHT,
  buildTunnelIndex,
  detectCarTunnelState,
  computeTunnelChaseDesired,
  clampCameraInsideTunnels,
} from '../tunnelCamera';

const ZERO_VEC3: [number, number, number] = [0, 0, 0];
const CAR_RIGIDBODY_USER_DATA = { surface: 'CAR' };
const CHASSIS_COLLIDER_ARGS: [number, number, number] = [1.14, 0.30, 2.18];
const CHASSIS_COLLIDER_POS: [number, number, number] = [0, 0.98, 0.04];
const VISUAL_GROUP_POS: [number, number, number] = [0, 0.02, 0];

const SURFACE_TIER: Record<SurfaceType, number> = {
  TRACK: 0,
  CURB: 1,
  CURB_WIDE: 2,
  CURB_APEX: 3,
  GRASS: 4,
  SAND: 5,
  GRAVEL: 6,
};

const ENGINE_WEAR_PER_SEC: Record<SurfaceType, number> = {
  TRACK: 0,
  CURB: 0, // White line causes 0 engine damage
  CURB_WIDE: 0.12,
  CURB_APEX: 0.28,
  GRASS: 0.65,
  SAND: 1.15,
  GRAVEL: 1.75,
};

const TIRE_SURFACE_WEAR_PER_SEC: Record<SurfaceType, number> = {
  TRACK: 0,
  CURB: 0.08,
  CURB_WIDE: 0.16,
  CURB_APEX: 0.30,
  GRASS: 0.40,
  SAND: 0.65,
  GRAVEL: 0.90,
};

const SURFACE_GRIP_BASE: Record<SurfaceType, number> = {
  TRACK: 1.0,
  CURB: 0.98,
  CURB_WIDE: 0.94,
  CURB_APEX: 0.90,
  GRASS: 0.72,
  SAND: 0.58,
  GRAVEL: 0.50,
};

function isPointInsideZoneStrip(
  zones: Array<{ pts: PitStopZonePoint[] }>,
  tx: number,
  ty: number,
  tz: number,
  latPad = 1.4
): boolean {
  for (let zi = 0; zi < zones.length; zi++) {
    const zPts = zones[zi].pts;
    for (let pi = 0; pi < zPts.length - 1; pi++) {
      const a = zPts[pi];
      const b = zPts[pi + 1];
      const dx = b.x - a.x;
      const dz = b.y - a.y;
      const l2 = dx * dx + dz * dz;
      const proj = l2 < 1e-6 ? 0 : Math.max(0, Math.min(1, ((tx - a.x) * dx + (tz - a.y) * dz) / l2));
      const cx = a.x + proj * dx;
      const cz = a.y + proj * dz;
      const cy = a.z + proj * (b.z - a.z);
      const hw = (a.width + proj * (b.width - a.width)) * 0.5;
      if (Math.hypot(tx - cx, tz - cz) <= hw + latPad && Math.abs(ty - cy) < 3.5) {
        return true;
      }
    }
  }
  return false;
}

const SKID_MAX_QUADS = 2400;
const SKID_LIFETIME_SEC = 150.0; // 2.5 minutes visible before disappearing
const SKID_FADE_SEC = 25.0;

const wheelRayFilter = (col: any): boolean => {
  const surf = (col?.parent()?.userData as { surface?: unknown } | undefined)?.surface;
  return surf !== 'WALL' && surf !== 'CAR';
};

const wallRayFilter = (col: any): boolean => {
  const surf = (col?.parent()?.userData as { surface?: unknown } | undefined)?.surface;
  return surf === 'WALL';
};

const WALL_PERIMETER_RAYS: ReadonlyArray<{ lx: number; lz: number; extent: number }> = [
  { lx: 1, lz: 0, extent: 1.18 },       // Right
  { lx: -1, lz: 0, extent: 1.18 },      // Left
  { lx: 0, lz: 1, extent: 2.22 },       // Front
  { lx: 0, lz: -1, extent: 2.22 },      // Rear
  { lx: 0.466, lz: 0.885, extent: 2.45 },  // Front-Right
  { lx: -0.466, lz: 0.885, extent: 2.45 }, // Front-Left
  { lx: 0.466, lz: -0.885, extent: 2.45 }, // Rear-Right
  { lx: -0.466, lz: -0.885, extent: 2.45 },// Rear-Left
];

const cameraRayFilter = (col: any): boolean => {
  const surf = (col?.parent()?.userData as { surface?: unknown } | undefined)?.surface;
  return surf !== 'CAR';
};

function isSurfaceType(val: unknown): val is SurfaceType {
  return typeof val === 'string' && Object.prototype.hasOwnProperty.call(SURFACE_TIER, val);
}

export interface CarTuning {
  maxSpeedKmh: number;
  accelForce: number;
  lateralGrip: number;
  steerRate: number;
  brakeForce: number;
  suspensionStiffness: number;
  suspensionDamper: number;
  suspensionTravel: number;
  primaryColor: string;
  secondaryColor: string;
}

export const CAR_CLASS_DEFAULTS: Record<CarClass, CarTuning & { label: string; color: string; desc: string }> = {
  f1: {
    label: '🏎️ Fórmula 1',
    maxSpeedKmh: 420,
    accelForce: 56,
    lateralGrip: 20.0,
    steerRate: 2.20,
    brakeForce: 2.15,
    suspensionStiffness: 56,
    suspensionDamper: 14.5,
    suspensionTravel: 1.02,
    primaryColor: '#e11d48',
    secondaryColor: '#f8fafc',
    color: '#e11d48',
    desc: 'Fórmula 1 real: alta carga aerodinâmica, travagem forte e curva sobre carris',
  },
  fe: {
    label: '⚡ Fórmula E',
    maxSpeedKmh: 330,
    accelForce: 54,
    lateralGrip: 16.5,
    steerRate: 2.30,
    brakeForce: 2.05,
    suspensionStiffness: 50,
    suspensionDamper: 13.0,
    suspensionTravel: 1.06,
    primaryColor: '#06b6d4',
    secondaryColor: '#0f172a',
    color: '#06b6d4',
    desc: 'Monolugar elétrico Gen3: gestão de bateria, travagem regenerativa, Attack Mode e carregamento rápido',
  },
  gt: {
    label: '🏁 GT Racing',
    maxSpeedKmh: 310,
    accelForce: 39,
    lateralGrip: 13.5,
    steerRate: 2.15,
    brakeForce: 1.70,
    suspensionStiffness: 46,
    suspensionDamper: 12.0,
    suspensionTravel: 1.10,
    primaryColor: '#2563eb',
    secondaryColor: '#f8fafc',
    color: '#2563eb',
    desc: 'Equilibrado, transferência de peso realista e deslize ligeiro no limite',
  },
  rally: {
    label: '🌲 Rally WRC',
    maxSpeedKmh: 255,
    accelForce: 45,
    lateralGrip: 9.5,
    steerRate: 2.40,
    brakeForce: 1.48,
    suspensionStiffness: 32,
    suspensionDamper: 8.8,
    suspensionTravel: 1.32,
    primaryColor: '#f59e0b',
    secondaryColor: '#0f172a',
    color: '#f59e0b',
    desc: 'Suspensão longa, tração em terra/bermas e deriva controlada em curva',
  },
  drift: {
    label: '🔥 Drift Pro',
    maxSpeedKmh: 270,
    accelForce: 42,
    lateralGrip: 6.8,
    steerRate: 2.55,
    brakeForce: 1.40,
    suspensionStiffness: 42,
    suspensionDamper: 10.5,
    suspensionTravel: 1.10,
    primaryColor: '#8b5cf6',
    secondaryColor: '#fbbf24',
    color: '#8b5cf6',
    desc: 'Traseira solta, direção rápida e derrapagens longas em contra-brecagem',
  },
};

const CLASS_HANDLING: Record<CarClass, {
  baseMaxLatAccel: number;
  aeroLatAccelAt300: number;
  yawGripHeadroom: number;
  maxDriftAngleRad: number;
  selfAlignStrength: number;
  offTrackGripScale: number;
  scrubDrag: number;
  aeroDragCoeff: number;
  aeroBrakeAt300: number;
}> = {
  f1:    { baseMaxLatAccel: 38, aeroLatAccelAt300: 28, yawGripHeadroom: 1.00, maxDriftAngleRad: 0.15, selfAlignStrength: 2.6, offTrackGripScale: 1.10, scrubDrag: 0.42, aeroDragCoeff: 0.00072, aeroBrakeAt300: 18.0 },
  fe:    { baseMaxLatAccel: 34, aeroLatAccelAt300: 19, yawGripHeadroom: 1.02, maxDriftAngleRad: 0.18, selfAlignStrength: 2.4, offTrackGripScale: 1.00, scrubDrag: 0.34, aeroDragCoeff: 0.00055, aeroBrakeAt300: 12.0 },
  gt:    { baseMaxLatAccel: 30, aeroLatAccelAt300: 13, yawGripHeadroom: 1.08, maxDriftAngleRad: 0.26, selfAlignStrength: 2.2, offTrackGripScale: 0.95, scrubDrag: 0.30, aeroDragCoeff: 0.00040, aeroBrakeAt300: 6.5 },
  rally: { baseMaxLatAccel: 27, aeroLatAccelAt300: 7,  yawGripHeadroom: 1.18, maxDriftAngleRad: 0.38, selfAlignStrength: 1.9, offTrackGripScale: 0.50, scrubDrag: 0.20, aeroDragCoeff: 0.00038, aeroBrakeAt300: 2.5 },
  drift: { baseMaxLatAccel: 25, aeroLatAccelAt300: 5,  yawGripHeadroom: 1.30, maxDriftAngleRad: 0.52, selfAlignStrength: 1.7, offTrackGripScale: 0.85, scrubDrag: 0.15, aeroDragCoeff: 0.00032, aeroBrakeAt300: 1.5 },
};

const SPEED_PRESET_TUNING: Record<
  SpeedPreset,
  Record<CarClass, {
    speedScale: number;
    accelScale: number;
    gripScale: number;
    alignScale: number;
    driftAngleScale: number;
  }>
> = {
  calm: {
    f1:    { speedScale: 0.66, accelScale: 0.78, gripScale: 1.14, alignScale: 1.30, driftAngleScale: 0.78 },
    fe:    { speedScale: 0.70, accelScale: 0.80, gripScale: 1.12, alignScale: 1.28, driftAngleScale: 0.80 },
    gt:    { speedScale: 0.72, accelScale: 0.82, gripScale: 1.14, alignScale: 1.25, driftAngleScale: 0.80 },
    rally: { speedScale: 0.76, accelScale: 0.84, gripScale: 1.18, alignScale: 1.30, driftAngleScale: 0.82 },
    drift: { speedScale: 0.74, accelScale: 0.82, gripScale: 1.22, alignScale: 1.38, driftAngleScale: 0.80 },
  },
  sport: {
    f1:    { speedScale: 0.86, accelScale: 0.95, gripScale: 1.02, alignScale: 1.05, driftAngleScale: 0.95 },
    fe:    { speedScale: 0.88, accelScale: 0.96, gripScale: 1.02, alignScale: 1.05, driftAngleScale: 0.95 },
    gt:    { speedScale: 0.88, accelScale: 0.96, gripScale: 1.02, alignScale: 1.05, driftAngleScale: 0.96 },
    rally: { speedScale: 0.90, accelScale: 0.97, gripScale: 1.04, alignScale: 1.05, driftAngleScale: 0.96 },
    drift: { speedScale: 0.88, accelScale: 0.95, gripScale: 1.05, alignScale: 1.08, driftAngleScale: 0.95 },
  },
  extreme: {
    f1:    { speedScale: 1.05, accelScale: 1.06, gripScale: 0.96, alignScale: 0.92, driftAngleScale: 1.08 },
    fe:    { speedScale: 1.04, accelScale: 1.05, gripScale: 0.96, alignScale: 0.92, driftAngleScale: 1.08 },
    gt:    { speedScale: 1.05, accelScale: 1.05, gripScale: 0.95, alignScale: 0.90, driftAngleScale: 1.12 },
    rally: { speedScale: 1.05, accelScale: 1.05, gripScale: 0.94, alignScale: 0.88, driftAngleScale: 1.15 },
    drift: { speedScale: 1.06, accelScale: 1.06, gripScale: 0.94, alignScale: 0.88, driftAngleScale: 1.15 },
  },
};

const SLIPSTREAM_BOOST: Record<CarClass, { speedMult: number; accelMult: number }> = {
  f1:    { speedMult: 1.07, accelMult: 1.06 },
  fe:    { speedMult: 1.05, accelMult: 1.05 },
  gt:    { speedMult: 1.06, accelMult: 1.05 },
  rally: { speedMult: 1.045, accelMult: 1.04 },
  drift: { speedMult: 1.045, accelMult: 1.04 },
};

const BODY_FLEX_BY_CLASS: Record<CarClass, { pitchMax: number; rollMax: number }> = {
  f1:    { pitchMax: 0.022, rollMax: 0.026 },
  fe:    { pitchMax: 0.024, rollMax: 0.028 },
  gt:    { pitchMax: 0.036, rollMax: 0.048 },
  rally: { pitchMax: 0.052, rollMax: 0.068 },
  drift: { pitchMax: 0.052, rollMax: 0.068 },
};

interface RapierCarControllerProps {
  spline: SplineNode[];
  controlPoints?: SplineNode[];
  isClosed?: boolean;
  isRaceActive?: boolean;
  branches?: RoadBranch[];
  pitSpline?: SplineNode[];
  nearbyCarDotsRef?: React.RefObject<Array<{ id: string; x: number; y?: number; z: number; isMe?: boolean }>>;
  groundY: number;
  cameraMode: 'chase' | 'cockpit' | 'orbit';
  speedPreset?: SpeedPreset;
  carClass?: CarClass;
  carTuning?: CarTuning;
  headlightsOn?: boolean;
  onToggleHeadlights?: () => void;
  onCycleCamera?: () => void;
  environmentTheme?: 'day' | 'sunset' | 'night';
  onTelemetry?: (data: TelemetryData) => void;
  resetTrigger?: number;
  raceStartTrigger?: number;
  recoverTrigger?: number;
  gridSlotIndex?: number;
  totalLaps?: number;
  externalRaceControl?: boolean;
  externalPhase?: 'loading' | 'ready' | 'lights' | 'green' | 'racing' | 'finished';
  externalLightsLit?: number;
  onSceneReady?: () => void;
  onLocalCarSample?: (sample: LocalCarNetSample) => void;
}

const WHEEL_RAY_ORIGIN_Y = 1.25;
const WHEEL_RAY_LIFT = 0.55; // 1.25 - 0.70 (keeps rays safely above asphalt even at full bottom-out)

const WHEEL_MOUNTS: [number, number, number][] = [
  [-1.1, WHEEL_RAY_ORIGIN_Y, 1.45],  // Front Left
  [1.1, WHEEL_RAY_ORIGIN_Y, 1.45],   // Front Right
  [-1.15, WHEEL_RAY_ORIGIN_Y, -1.25], // Rear Left
  [1.15, WHEEL_RAY_ORIGIN_Y, -1.25],  // Rear Right
];

export const RapierCarController: React.FC<RapierCarControllerProps> = React.memo(({
  spline,
  controlPoints,
  isClosed = true,
  isRaceActive = true,
  branches,
  pitSpline,
  nearbyCarDotsRef,
  groundY,
  cameraMode,
  speedPreset = 'sport',
  carClass = 'f1',
  carTuning,
  headlightsOn = true,
  onToggleHeadlights,
  onCycleCamera,
  environmentTheme = 'day',
  onTelemetry,
  resetTrigger = 0,
  raceStartTrigger = 0,
  recoverTrigger = 0,
  gridSlotIndex = 0,
  totalLaps,
  externalRaceControl = false,
  externalPhase = 'loading',
  externalLightsLit = 0,
  onSceneReady,
  onLocalCarSample,
}) => {
  const rbRef = useRef<RapierRigidBody>(null);
  const visualGroupRef = useRef<THREE.Group>(null);
  const { rapier, world } = useRapier();

  const isRaceActiveRef = useRef(isRaceActive);
  isRaceActiveRef.current = isRaceActive;
  const isClosedRef = useRef(isClosed);
  isClosedRef.current = isClosed;
  const externalRaceControlRef = useRef(externalRaceControl);
  externalRaceControlRef.current = externalRaceControl;
  const externalPhaseRef = useRef(externalPhase);
  externalPhaseRef.current = externalPhase;
  const externalLightsLitRef = useRef(externalLightsLit);
  externalLightsLitRef.current = externalLightsLit;
  const totalLapsRef = useRef(totalLaps);
  totalLapsRef.current = totalLaps;
  const onSceneReadyRef = useRef(onSceneReady);
  onSceneReadyRef.current = onSceneReady;
  const onLocalCarSampleRef = useRef(onLocalCarSample);
  onLocalCarSampleRef.current = onLocalCarSample;
  const headlightsOnRef = useRef(headlightsOn);
  headlightsOnRef.current = headlightsOn;
  const onToggleHeadlightsRef = useRef(onToggleHeadlights);
  onToggleHeadlightsRef.current = onToggleHeadlights;
  const onCycleCameraRef = useRef(onCycleCamera);
  onCycleCameraRef.current = onCycleCamera;

  const keys = useRef<{ [key: string]: boolean }>({});
  const steerRef = useRef(0);
  const visualSteerRef = useRef(0);
  const wheelRollRef = useRef(0);
  const brakeLightRef = useRef(0);
  const camPosRef = useRef(new THREE.Vector3());
  const camLookRef = useRef(new THREE.Vector3());
  const camFovRef = useRef(50);
  const tunnelBlendRef = useRef(0);
  const telemetryAccRef = useRef(0);
  const netEmitAccRef = useRef(0);
  const wasIdleOrbitRef = useRef(false);
  const lastSplineIdxRef = useRef(0);
  const lapStartRef = useRef(performance.now());
  const lapNumberRef = useRef(1);
  const completedLapsRef = useRef(0);
  const bestLapRef = useRef<number | null>(null);
  const lastLapRef = useRef<number | null>(null);
  const passedMidRef = useRef(false);
  const passedCp1Ref = useRef(false);
  const passedCp2Ref = useRef(false);
  const wasAtStartRef = useRef(true);
  const unwrappedDistRef = useRef(0);
  const prevTrackSRef = useRef(0);
  const raceGoTimestampRef = useRef(performance.now());
  const finishedRef = useRef(false);
  const finishTimeMsRef = useRef<number | null>(null);
  const sceneReadyEmittedRef = useRef(false);
  const prevExtPhaseRef = useRef<string | undefined>(undefined);
  const prevExtLightsRef = useRef(0);

  const raceStartPhaseRef = useRef<RaceStartPhase>('ready');
  const startSeqTimerRef = useRef(0);
  const startLightsLitRef = useRef(0);
  const recoveryNoticeUntilRef = useRef(0);
  const flippedSecRef = useRef(0);
  const lastPublishedPhaseRef = useRef<RaceStartPhase>('ready');
  const lastPublishedLightsRef = useRef(0);
  const lastPublishedHeadlightsRef = useRef(headlightsOn);
  const lastPublishedBrakingRef = useRef(false);
  const gpRecoverCooldownRef = useRef(0);
  const gpLightsCooldownRef = useRef(0);
  const gpCameraCooldownRef = useRef(0);
  const gearRef = useRef(0);
  const rpmNormRef = useRef(0);
  const prevPitStatusRef = useRef<PitStopStatus>('none');
  const pitGunAccRef = useRef(0);

  const engineHealthRef = useRef(100);
  const tireHealthRef = useRef(100);
  const batteryPctRef = useRef(100);
  const attackModeRemainingRef = useRef(0);
  const attackModeActiveRef = useRef(false);
  const attackZoneCooldownRef = useRef(0);
  const attackActivatePendingRef = useRef(false);
  const lastIsRegeneratingRef = useRef(false);
  const lastIsChargingRef = useRef(false);
  const lastIsDraftingRef = useRef(false);
  const drsAvailableRef = useRef(false);
  const drsActiveRef = useRef(false);
  const drsRequestedRef = useRef(false);
  const lastPublishedDrsAvailRef = useRef(false);
  const lastPublishedDrsActiveRef = useRef(false);
  const lastPublishedDraftingRef = useRef(false);
  const bodyPitchRef = useRef(0);
  const bodyRollRef = useRef(0);
  const camHeadingDirRef = useRef(new THREE.Vector3(0, 0, 1));
  const particleApiRef = useRef<ParticleEmitterApi | null>(null);
  const particleAccRef = useRef(0);
  const sparkAccRef = useRef(0);
  const excursionEntrySpeedMsRef = useRef(0);
  const excursionMaxTierRef = useRef(0);
  const lastCollisionTimeRef = useRef(0);
  const lastCarCollisionTimeRef = useRef(0);
  const lastWallCollisionTimeRef = useRef(0);
  const lastWallContactMsRef = useRef(0);
  const prevSpeedKmhRef = useRef(0);
  const pitStopTimerRef = useRef(0);
  const pitStopDoneUntilRef = useRef(0);

  // Bridge refs between fixed-timestep useBeforePhysicsStep and render-frame useFrame
  const lastGroundedWheelsRef = useRef(0);
  const lastSumHitToiRef = useRef(0);
  const lastForwardSpeedRef = useRef(0);
  const lastLateralSpeedRef = useRef(0);
  const lastSpeedKmhRef = useRef(0);
  const lastCurrentSurfaceRef = useRef<SurfaceType>('TRACK');
  const lastCurrentTierRef = useRef(0);
  const lastThrottleRef = useRef(0);
  const lastBrakeRef = useRef(0);
  const lastHandbrakeRef = useRef(false);
  const lastInPitBoxZoneRef = useRef(false);
  const lastPitStopStatusRef = useRef<PitStopStatus>('none');
  const lastIsFlippedRef = useRef(false);
  const lastIsHeldOnGridRef = useRef(true);
  const lastCornerWarningRef = useRef<CornerWarningLevel>('green');
  const forceNetEmitRef = useRef(false);
  const physicsSteppedRef = useRef(false);

  // Pooled GPU-fading skid mark ring buffer (1 draw call, zero per-frame allocations)
  const skidClockRef = useRef(0);
  const skidHeadRef = useRef(0);
  const prevWheelPosRef = useMemo(
    () => WHEEL_MOUNTS.map(() => ({ valid: false, x: 0, y: 0, z: 0 })),
    []
  );
  const wheelHitData = useMemo(
    () => WHEEL_MOUNTS.map(() => ({ grounded: false, hx: 0, hy: 0, hz: 0 })),
    []
  );

  const skidResources = useMemo(() => {
    const positions = new Float32Array(SKID_MAX_QUADS * 4 * 3);
    const birthTimes = new Float32Array(SKID_MAX_QUADS * 4).fill(-9999);
    const alphas = new Float32Array(SKID_MAX_QUADS * 4);
    const indices = new Uint16Array(SKID_MAX_QUADS * 6);
    for (let q = 0; q < SKID_MAX_QUADS; q++) {
      const v = q * 4;
      const i = q * 6;
      indices[i] = v;
      indices[i + 1] = v + 1;
      indices[i + 2] = v + 2;
      indices[i + 3] = v + 2;
      indices[i + 4] = v + 1;
      indices[i + 5] = v + 3;
    }

    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const birthAttr = new THREE.BufferAttribute(birthTimes, 1);
    birthAttr.setUsage(THREE.DynamicDrawUsage);
    const alphaAttr = new THREE.BufferAttribute(alphas, 1);
    alphaAttr.setUsage(THREE.DynamicDrawUsage);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', posAttr);
    geo.setAttribute('aBirthTime', birthAttr);
    geo.setAttribute('aAlpha', alphaAttr);
    geo.setIndex(new THREE.BufferAttribute(indices, 1));

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uLifetime: { value: SKID_LIFETIME_SEC },
        uFadeDuration: { value: SKID_FADE_SEC },
      },
      vertexShader: `
        attribute float aBirthTime;
        attribute float aAlpha;
        varying float vBirthTime;
        varying float vAlpha;
        void main() {
          vBirthTime = aBirthTime;
          vAlpha = aAlpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uLifetime;
        uniform float uFadeDuration;
        varying float vBirthTime;
        varying float vAlpha;
        void main() {
          float age = uTime - vBirthTime;
          if (age < 0.0 || age > uLifetime || vAlpha <= 0.005) discard;
          float fade = 1.0 - smoothstep(uLifetime - uFadeDuration, uLifetime, age);
          float alpha = vAlpha * fade;
          if (alpha <= 0.005) discard;
          gl_FragColor = vec4(0.05, 0.05, 0.06, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      side: THREE.DoubleSide,
    });

    return { geo, mat, positions, birthTimes, alphas, posAttr, birthAttr, alphaAttr };
  }, []);

  useEffect(() => {
    return () => {
      skidResources.geo.dispose();
      skidResources.mat.dispose();
    };
  }, [skidResources]);

  const clearSkidMarks = () => {
    skidResources.alphas.fill(0);
    skidResources.birthTimes.fill(-9999);
    skidHeadRef.current = 0;
    for (let i = 0; i < prevWheelPosRef.length; i++) {
      prevWheelPosRef[i].valid = false;
    }
    skidResources.alphaAttr.needsUpdate = true;
    skidResources.birthAttr.needsUpdate = true;
  };

  const pitStopZones = useMemo(
    () => computePitStopZones(branches, pitSpline),
    [branches, pitSpline]
  );

  const electricZones = useMemo(
    () => (carClass === 'fe' ? computeElectricTrackZones(controlPoints || [], spline, isClosed, true) : []),
    [carClass, controlPoints, spline, isClosed]
  );
  const attackZones = useMemo(
    () => electricZones.filter((z) => z.kind === 'attack'),
    [electricZones]
  );
  const chargeZones = useMemo(
    () => electricZones.filter((z) => z.kind === 'charge'),
    [electricZones]
  );

  const mainArcSampler = useMemo(
    () => buildSplineArcSampler(spline, isClosed),
    [spline, isClosed]
  );

  const cornerCurvatureProfile = useMemo(() => {
    const step = 6;
    const L = mainArcSampler.totalLen;
    if (L < 25) return { step, kappas: new Float32Array(0) };
    const count = Math.max(4, Math.floor(L / step) + 1);
    const kappas = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const s = i * step;
      if (!isClosed && (s < 6 || s > L - 6)) {
        kappas[i] = 0;
        continue;
      }
      const spA = mainArcSampler.sampleAt(s - 6);
      const spB = mainArcSampler.sampleAt(s + 6);
      const dotTan = Math.max(-1, Math.min(1, spA.tx * spB.tx + spA.tz * spB.tz));
      kappas[i] = Math.acos(dotTan) / 12.0;
    }
    return { step, kappas };
  }, [mainArcSampler, isClosed]);

  const tunnelIndex = useMemo(
    () => buildTunnelIndex(spline, isClosed, branches),
    [spline, isClosed, branches]
  );

  useEffect(() => {
    return () => {
      carSoundEngine.silence();
      liveCarMotion.active = false;
    };
  }, []);

  const beginStartCountdown = () => {
    if (externalRaceControlRef.current) return;
    if (raceStartPhaseRef.current !== 'ready') return;
    raceStartPhaseRef.current = 'lights';
    startSeqTimerRef.current = 0;
    startLightsLitRef.current = 1;
    carSoundEngine.playStartLightBeep(false);
  };

  useEffect(() => {
    registerStartCountdownHandler(() => beginStartCountdown());
    return () => registerStartCountdownHandler(null);
  }, []);

  const presetConfig = useMemo(() => {
    const def = CAR_CLASS_DEFAULTS[carClass];
    const base = carTuning || def;
    const pMod = SPEED_PRESET_TUNING[speedPreset][carClass];
    return {
      maxSpeedKmh: Math.max(170, Math.round(base.maxSpeedKmh * pMod.speedScale)),
      accelForce: Math.round(base.accelForce * pMod.accelScale),
      reverseForce: Math.round(base.accelForce * pMod.accelScale * 0.55),
      lateralGrip: base.lateralGrip,
      presetGripScale: pMod.gripScale,
      presetAlignScale: pMod.alignScale,
      presetDriftAngleScale: pMod.driftAngleScale,
      steerRate: base.steerRate,
      brakeForce: base.brakeForce ?? def.brakeForce,
      suspensionStiffness: base.suspensionStiffness ?? def.suspensionStiffness,
      suspensionDamper: base.suspensionDamper ?? def.suspensionDamper,
      suspensionTravel: base.suspensionTravel ?? def.suspensionTravel,
      primaryColor: base.primaryColor || def.primaryColor,
      secondaryColor: base.secondaryColor || def.secondaryColor,
    };
  }, [speedPreset, carClass, carTuning]);

  const spawnPose = useMemo(() => {
    if (!spline || spline.length < 2) {
      return { pos: [0, groundY + 2, 0] as [number, number, number], yaw: 0, sCar: 0 };
    }
    const slotPose = computeGridSlotPose(spline, isClosed, gridSlotIndex);
    return {
      pos: [slotPose.x, slotPose.y + 0.30, slotPose.z] as [number, number, number],
      yaw: slotPose.yaw,
      sCar: slotPose.sCar,
    };
  }, [spline, isClosed, groundY, gridSlotIndex]);

  const minSplineY = useMemo(() => {
    if (!spline || spline.length === 0) return 0;
    let m = Infinity;
    for (const n of spline) {
      const z = n.z ?? 0;
      if (z < m) m = z;
    }
    return Number.isFinite(m) ? m : 0;
  }, [spline]);

  const localFloorCheckRadiusSq = useMemo(() => {
    let maxR = 30;
    if (spline && spline.length > 0) {
      for (const n of spline) {
        const hw = (n.width || 18) * 0.5;
        const reach = hw + Math.max(bermaWidth(n, 'L'), bermaWidth(n, 'R')) + 8;
        if (reach > maxR) maxR = reach;
      }
    }
    return maxR * maxR;
  }, [spline]);

  const resetToGridStart = (resetStats = true) => {
    const rb = rbRef.current;
    if (!rb) return;
    const eqComp = 24 / (4 * Math.max(10, presetConfig.suspensionStiffness));
    const eqRideY = Math.max(0.18, presetConfig.suspensionTravel - eqComp - 0.70);
    let targetY = spawnPose.pos[1] - 0.30 + eqRideY + 0.04;
    try {
      const originY = spawnPose.pos[1] + 50;
      const ray = new rapier.Ray(
        { x: spawnPose.pos[0], y: originY, z: spawnPose.pos[2] },
        { x: 0, y: -1, z: 0 }
      );
      const hit = world.castRay(ray, 120, true, undefined, undefined, undefined, rb, wheelRayFilter);
      const hitToi = hit ? ((hit as any).timeOfImpact ?? (hit as any).toi) : undefined;
      if (typeof hitToi === 'number' && hitToi >= 0) {
        const hitY = originY - hitToi;
        targetY = Math.max(spawnPose.pos[1] - 1.2, hitY + eqRideY + 0.04);
      }
    } catch {
      // Fallback to spawnPose.pos[1] if Rapier world is not ready
    }
    rb.setTranslation({ x: spawnPose.pos[0], y: targetY, z: spawnPose.pos[2] }, true);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spawnPose.yaw);
    rb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
    rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
    const bodyObj = visualGroupRef.current?.parent;
    if (bodyObj) {
      bodyObj.position.set(spawnPose.pos[0], targetY, spawnPose.pos[2]);
      bodyObj.quaternion.copy(q);
    }
    if (visualGroupRef.current) {
      const tireBottom = carClass === 'f1' || carClass === 'fe' ? -0.06 : -0.02;
      visualGroupRef.current.position.y = -eqRideY - tireBottom + 0.005;
    }
    camPosRef.current.set(0, 0, 0);
    camLookRef.current.set(0, 0, 0);
    tunnelBlendRef.current = 0;
    for (let i = 0; i < prevWheelPosRef.length; i++) {
      prevWheelPosRef[i].valid = false;
    }
    if (resetStats) {
      engineHealthRef.current = 100;
      tireHealthRef.current = 100;
      batteryPctRef.current = 100;
      attackModeRemainingRef.current = 0;
      attackModeActiveRef.current = false;
      attackZoneCooldownRef.current = 0;
      attackActivatePendingRef.current = false;
      lastIsRegeneratingRef.current = false;
      lastIsChargingRef.current = false;
      lastIsDraftingRef.current = false;
      drsAvailableRef.current = false;
      drsActiveRef.current = false;
      drsRequestedRef.current = false;
      bodyPitchRef.current = 0;
      bodyRollRef.current = 0;
      particleApiRef.current?.clear();
      excursionEntrySpeedMsRef.current = 0;
      excursionMaxTierRef.current = 0;
      pitStopTimerRef.current = 0;
      pitStopDoneUntilRef.current = 0;
      prevSpeedKmhRef.current = 0;
      flippedSecRef.current = 0;
      recoveryNoticeUntilRef.current = 0;
      wasIdleOrbitRef.current = false;
      lapNumberRef.current = 1;
      completedLapsRef.current = 0;
      lapStartRef.current = performance.now();
      raceGoTimestampRef.current = performance.now();
      passedMidRef.current = false;
      passedCp1Ref.current = false;
      passedCp2Ref.current = false;
      wasAtStartRef.current = true;
      unwrappedDistRef.current = spawnPose.sCar;
      const L = mainArcSampler.totalLen;
      prevTrackSRef.current = L > 0 ? ((spawnPose.sCar % L) + L) % L : 0;
      finishedRef.current = false;
      finishTimeMsRef.current = null;
      prevExtPhaseRef.current = undefined;
      prevExtLightsRef.current = 0;
      raceStartPhaseRef.current = 'ready';
      startLightsLitRef.current = 0;
      startSeqTimerRef.current = 0;
      clearSkidMarks();
    }
  };

  const recoverCarOnTrack = (penaltyMeters = 35) => {
    const rb = rbRef.current;
    if (!rb) return;
    if (raceStartPhaseRef.current === 'ready' || raceStartPhaseRef.current === 'lights') {
      resetToGridStart(false);
      return;
    }
    const t = rb.translation();
    const sCrash = mainArcSampler.nearestS(t.x, t.z);
    const sRecover = isClosedRef.current ? sCrash - penaltyMeters : Math.max(0, sCrash - penaltyMeters);
    const sp = mainArcSampler.sampleAt(sRecover);
    const surfaceBaseY = sp.y + Math.abs(sp.bankSin) * ((sp.width || 18) * 0.5);
    let targetY = surfaceBaseY + 0.9;
    try {
      const originY = surfaceBaseY + 45;
      const ray = new rapier.Ray(
        { x: sp.x, y: originY, z: sp.z },
        { x: 0, y: -1, z: 0 }
      );
      const hit = world.castRay(ray, 110, true, undefined, undefined, undefined, rb, wheelRayFilter);
      const hitToi = hit ? ((hit as any).timeOfImpact ?? (hit as any).toi) : undefined;
      if (typeof hitToi === 'number' && hitToi >= 0) {
        const hitY = originY - hitToi;
        targetY = Math.max(surfaceBaseY - 1.5, hitY + 0.75);
      }
    } catch {
      // Fallback to surfaceBaseY if Rapier world is not ready
    }
    const yaw = Math.atan2(sp.tx, sp.tz);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    rb.setTranslation({ x: sp.x, y: targetY, z: sp.z }, true);
    rb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    rb.setLinvel({ x: 0, y: 0, z: 0 }, true);
    rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
    const bodyObj = visualGroupRef.current?.parent;
    if (bodyObj) {
      bodyObj.position.set(sp.x, targetY, sp.z);
      bodyObj.quaternion.copy(q);
    }

    if (mainArcSampler.totalLen > 20) {
      const L = mainArcSampler.totalLen;
      const actualPenalty = isClosedRef.current ? penaltyMeters : Math.max(0, sCrash - sRecover);
      prevTrackSRef.current = ((sRecover % L) + L) % L;
      unwrappedDistRef.current -= actualPenalty;
    }

    excursionEntrySpeedMsRef.current = 0;
    excursionMaxTierRef.current = 0;
    drsAvailableRef.current = false;
    drsActiveRef.current = false;
    drsRequestedRef.current = false;
    bodyPitchRef.current = 0;
    bodyRollRef.current = 0;
    particleApiRef.current?.clear();
    pitStopTimerRef.current = 0;
    prevSpeedKmhRef.current = 0;
    flippedSecRef.current = 0;
    camPosRef.current.set(0, 0, 0);
    camLookRef.current.set(0, 0, 0);
    tunnelBlendRef.current = 0;
    for (let i = 0; i < prevWheelPosRef.length; i++) {
      prevWheelPosRef[i].valid = false;
    }
    recoveryNoticeUntilRef.current = performance.now() + 2600;
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      resetToGridStart(true);
      if (!sceneReadyEmittedRef.current && spline && spline.length > 2) {
        sceneReadyEmittedRef.current = true;
        onSceneReadyRef.current?.();
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [spawnPose.pos[0], spawnPose.pos[1], spawnPose.pos[2]]);

  useEffect(() => {
    const clearKeys = () => {
      keys.current = {};
    };
    const isEditableElement = (el: EventTarget | null) => {
      const target = el as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);
    };
    const onFocusIn = (e: FocusEvent) => {
      if (isEditableElement(e.target)) {
        clearKeys();
      }
    };
    const onPointerDown = () => {
      carSoundEngine.unlock();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;

      if (
        e.code === 'Space' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowDown' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        e.preventDefault();
        if (e.code === 'Space' && document.activeElement instanceof HTMLButtonElement) {
          document.activeElement.blur();
        }
      }

      carSoundEngine.unlock();

      const k = e.key.toLowerCase();
      keys.current[k] = true;

      if (k === 'm' && !e.repeat) {
        toggleAudioMuted();
        return;
      }

      if (
        (k === 'e' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') &&
        !e.repeat &&
        carClass === 'f1' &&
        (drsAvailableRef.current || drsActiveRef.current)
      ) {
        drsRequestedRef.current = !drsRequestedRef.current;
        return;
      }

      if (!externalRaceControlRef.current && isRaceActiveRef.current && raceStartPhaseRef.current === 'ready') {
        if (e.repeat) return;
        const isModifier =
          k === 'shift' || k === 'control' || k === 'alt' || k === 'meta' ||
          k === 'tab' || k === 'escape' || k === 'capslock' ||
          k === 'l' || k === 'c' || k === 'm' || /^f\d+$/.test(k);
        if (isModifier) return;
        if (k === 'r' && e.shiftKey) {
          resetToGridStart(true);
        } else {
          beginStartCountdown();
        }
        return;
      }

      if (k === 'r' && !e.repeat) {
        if (e.shiftKey && !externalRaceControlRef.current) resetToGridStart(true);
        else recoverCarOnTrack(35);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keys.current[e.key.toLowerCase()] = false;
    };
    window.addEventListener('blur', clearKeys);
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('blur', clearKeys);
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [spawnPose, mainArcSampler]);

  useEffect(() => {
    if (resetTrigger > 0) resetToGridStart(true);
  }, [resetTrigger]);

  useEffect(() => {
    if (raceStartTrigger > 0) resetToGridStart(true);
  }, [raceStartTrigger]);

  useEffect(() => {
    if (recoverTrigger > 0) recoverCarOnTrack(35);
  }, [recoverTrigger]);

  // Temp vectors and rays to avoid per-frame allocations in useFrame
  const tmpQuat = useMemo(() => new THREE.Quaternion(), []);
  const tmpPos = useMemo(() => new THREE.Vector3(), []);
  const tmpVel = useMemo(() => new THREE.Vector3(), []);
  const tmpForward = useMemo(() => new THREE.Vector3(), []);
  const tmpRight = useMemo(() => new THREE.Vector3(), []);
  const tmpUp = useMemo(() => new THREE.Vector3(), []);
  const tmpDown = useMemo(() => new THREE.Vector3(), []);
  const tmpRayOrigin = useMemo(() => new THREE.Vector3(), []);
  const tmpPointVel = useMemo(() => new THREE.Vector3(), []);
  const tmpAngVel = useMemo(() => new THREE.Vector3(), []);
  const tmpAvgNormal = useMemo(() => new THREE.Vector3(), []);
  const tmpRoadForward = useMemo(() => new THREE.Vector3(), []);
  const tmpRollError = useMemo(() => new THREE.Vector3(), []);
  const tmpNextAngVel = useMemo(() => new THREE.Vector3(), []);
  const tmpUprightError = useMemo(() => new THREE.Vector3(), []);
  const tmpWorldUp = useMemo(() => new THREE.Vector3(0, 1, 0), []);
  const tmpCamOffset = useMemo(() => new THREE.Vector3(), []);
  const tmpDesiredCam = useMemo(() => new THREE.Vector3(), []);
  const tmpLookTarget = useMemo(() => new THREE.Vector3(), []);
  const tmpLookUpOffset = useMemo(() => new THREE.Vector3(0, 1.5, 0), []);
  const tmpCamCarPos = useMemo(() => new THREE.Vector3(), []);
  const tmpCamCarQuat = useMemo(() => new THREE.Quaternion(), []);
  const tmpCamForward = useMemo(() => new THREE.Vector3(), []);
  const tmpCamPivot = useMemo(() => new THREE.Vector3(), []);
  const tmpCamRayDir = useMemo(() => new THREE.Vector3(), []);
  const tmpVelDir = useMemo(() => new THREE.Vector3(), []);
  const tmpBlendFwd = useMemo(() => new THREE.Vector3(), []);
  const tmpCamRight = useMemo(() => new THREE.Vector3(), []);
  const tmpCamRay = useMemo(
    () => new rapier.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }),
    [rapier]
  );
  const tmpWheelRays = useMemo(
    () => WHEEL_MOUNTS.map(() => new rapier.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 })),
    [rapier]
  );
  const tmpWallRay = useMemo(
    () => new rapier.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }),
    [rapier]
  );
  const tmpWallRayOrigin = useMemo(() => new THREE.Vector3(), []);
  const tmpWallRayDir = useMemo(() => new THREE.Vector3(), []);

  useEffect(() => {
    lastSplineIdxRef.current = 0;
    clearSkidMarks();
  }, [spline]);

  const handleCollisionEnter = useCallback((payload: CollisionEnterPayload) => {
    const otherUserData = payload.other.rigidBody?.userData as
      | { surface?: string; vel?: { x: number; y: number; z: number } }
      | undefined;
    const otherSurface = otherUserData?.surface;
    if (otherSurface !== 'WALL' && otherSurface !== 'CAR') return;

    const rb = rbRef.current;
    if (!rb) return;
    const now = performance.now();
    const lv = rb.linvel();

    if (otherSurface === 'CAR') {
      const otherVel = otherUserData?.vel ?? payload.other.rigidBody?.linvel?.() ?? { x: 0, y: 0, z: 0 };
      // Prevent unnatural backward rebound when bumping a car moving in the same direction
      const r = rb.rotation();
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(r.x, r.y, r.z, r.w)).normalize();
      const otherFwd = (otherVel.x || 0) * fwd.x + (otherVel.y || 0) * fwd.y + (otherVel.z || 0) * fwd.z;
      const myFwd = lv.x * fwd.x + lv.y * fwd.y + lv.z * fwd.z;
      if (otherFwd > 3.0 && myFwd < otherFwd * 0.85) {
        const boost = otherFwd * 0.85 - myFwd;
        rb.setLinvel(
          {
            x: lv.x + fwd.x * boost,
            y: lv.y + fwd.y * boost,
            z: lv.z + fwd.z * boost,
          },
          true
        );
      }

      if (now - lastCarCollisionTimeRef.current < 1100) return;
      const relSpeedKmh =
        Math.hypot(lv.x - (otherVel.x || 0), lv.y - (otherVel.y || 0), lv.z - (otherVel.z || 0)) * 3.6;
      if (relSpeedKmh < 24) return;
      const dmg =
        relSpeedKmh < 45
          ? (relSpeedKmh - 20) * 0.04
          : Math.min(3.5, 1.0 + (relSpeedKmh - 45) * 0.03);
      engineHealthRef.current = Math.max(35, engineHealthRef.current - dmg);
      lastCarCollisionTimeRef.current = now;
      lastCollisionTimeRef.current = now;
      carSoundEngine.playImpact(Math.min(1, relSpeedKmh / 140), 'car');
      return;
    }

    lastWallContactMsRef.current = now;
    if (now - lastWallCollisionTimeRef.current < 850) return;
    const currentSpeed = Math.hypot(lv.x, lv.y, lv.z) * 3.6;
    const impactSpeed = Math.max(prevSpeedKmhRef.current, currentSpeed);
    if (impactSpeed >= 32) {
      const dmg = Math.min(5.5, Math.max(0.8, (impactSpeed - 28) * 0.032));
      engineHealthRef.current = Math.max(35, engineHealthRef.current - dmg);
      lastWallCollisionTimeRef.current = now;
      lastCollisionTimeRef.current = now;
      carSoundEngine.playImpact(Math.min(1, impactSpeed / 160), 'wall');
    }
  }, []);

  useBeforePhysicsStep(() => {
    const rb = rbRef.current;
    if (!rb) return;

    const dt = 1 / 60;
    const t = rb.translation();
    const r = rb.rotation();
    const lv = rb.linvel();
    const av = rb.angvel();

    tmpPos.set(t.x, t.y, t.z);
    tmpQuat.set(r.x, r.y, r.z, r.w);
    tmpVel.set(lv.x, lv.y, lv.z);
    tmpAngVel.set(av.x, av.y, av.z);

    // Advance F1 race start lights sequence (Red 1 -> 2 -> 3 -> Green GO)
    const nowMs = performance.now();
    if (externalRaceControlRef.current) {
      const extPhase = externalPhaseRef.current || 'loading';
      const extLights = externalLightsLitRef.current || 0;
      const wasHeldPhase =
        prevExtPhaseRef.current === undefined ||
        prevExtPhaseRef.current === 'loading' ||
        prevExtPhaseRef.current === 'ready' ||
        prevExtPhaseRef.current === 'lights';

      if (extPhase === 'loading' || extPhase === 'ready') {
        raceStartPhaseRef.current = 'ready';
        startLightsLitRef.current = 0;
      } else if (extPhase === 'lights') {
        raceStartPhaseRef.current = 'lights';
        startLightsLitRef.current = extLights;
        if (extLights > prevExtLightsRef.current && extLights >= 1 && extLights <= 3) {
          carSoundEngine.playStartLightBeep(false);
        }
      } else if (extPhase === 'green' || extPhase === 'racing' || extPhase === 'finished') {
        raceStartPhaseRef.current = extPhase === 'green' ? 'green' : 'racing';
        startLightsLitRef.current = 0;
        if (wasHeldPhase) {
          raceGoTimestampRef.current = nowMs;
          lapStartRef.current = nowMs;
          lapNumberRef.current = 1;
          completedLapsRef.current = 0;
          passedMidRef.current = false;
          passedCp1Ref.current = false;
          passedCp2Ref.current = false;
          wasAtStartRef.current = true;
          carSoundEngine.playStartLightBeep(true);
        }
      }
      prevExtPhaseRef.current = extPhase;
      prevExtLightsRef.current = extLights;
    } else if (raceStartPhaseRef.current === 'lights') {
      startSeqTimerRef.current += dt;
      const tSeq = startSeqTimerRef.current;
      if (tSeq >= 2.7) {
        raceStartPhaseRef.current = 'green';
        startLightsLitRef.current = 0;
        startSeqTimerRef.current = 0;
        raceGoTimestampRef.current = nowMs;
        lapStartRef.current = nowMs;
        lapNumberRef.current = 1;
        completedLapsRef.current = 0;
        passedMidRef.current = false;
        passedCp1Ref.current = false;
        passedCp2Ref.current = false;
        wasAtStartRef.current = true;
        carSoundEngine.playStartLightBeep(true);
      } else if (tSeq >= 1.8 && startLightsLitRef.current < 3) {
        startLightsLitRef.current = 3;
        carSoundEngine.playStartLightBeep(false);
      } else if (tSeq >= 0.9 && startLightsLitRef.current < 2) {
        startLightsLitRef.current = 2;
        carSoundEngine.playStartLightBeep(false);
      }
    } else if (raceStartPhaseRef.current === 'green') {
      startSeqTimerRef.current += dt;
      if (startSeqTimerRef.current >= 1.8) {
        raceStartPhaseRef.current = 'racing';
      }
    }

    const isHeldOnGrid =
      raceStartPhaseRef.current === 'ready' || raceStartPhaseRef.current === 'lights';

    // Recover onto track if fallen far below world
    if (tmpPos.y < groundY - 30) {
      recoverCarOnTrack(35);
      return;
    }

    tmpForward.set(0, 0, 1).applyQuaternion(tmpQuat).normalize();
    tmpRight.set(1, 0, 0).applyQuaternion(tmpQuat).normalize();
    tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat).normalize();
    tmpDown.copy(tmpUp).negate();

    // Inputs (Keyboard + Gamepad)
    const gpInput = pollGamepadDrivingInput(nowMs);
    if (gpInput.anyInputActive) {
      carSoundEngine.unlock();
    }
    const gpThrottle = gpInput.throttle;
    const gpBrake = gpInput.brake;
    const gpSteer = gpInput.steer;
    const gpHandbrake = gpInput.handbrake;

    if (gpInput.connected) {
      if (gpInput.justToggleHeadlights && nowMs > gpLightsCooldownRef.current) {
        gpLightsCooldownRef.current = nowMs + 300;
        onToggleHeadlightsRef.current?.();
      }
      if (gpInput.justCycleCamera && nowMs > gpCameraCooldownRef.current) {
        gpCameraCooldownRef.current = nowMs + 300;
        onCycleCameraRef.current?.();
      }
      if (!externalRaceControlRef.current && isRaceActiveRef.current && raceStartPhaseRef.current === 'ready') {
        if (gpInput.anyStartPressed) {
          beginStartCountdown();
        }
      } else if (!isHeldOnGrid && gpInput.justRecover && nowMs > gpRecoverCooldownRef.current) {
        gpRecoverCooldownRef.current = nowMs + 500;
        recoverCarOnTrack(35);
        return;
      }
    }

    const kbThrottle = (keys.current['w'] || keys.current['arrowup']) ? 1 : 0;
    const kbBrake = (keys.current['s'] || keys.current['arrowdown']) ? 1 : 0;
    const kbLeft = (keys.current['a'] || keys.current['arrowleft']) ? 1 : 0;
    const kbRight = (keys.current['d'] || keys.current['arrowright']) ? 1 : 0;
    const kbHandbrake = Boolean(keys.current[' ']);

    const preFwdSpeed = tmpVel.dot(tmpForward);
    const isAutoCoastStop = finishedRef.current;
    const throttle = isHeldOnGrid || isAutoCoastStop ? 0 : Math.max(kbThrottle, gpThrottle);
    const brake = isHeldOnGrid
      ? 0
      : isAutoCoastStop
      ? preFwdSpeed > 1.0
        ? 0.55
        : 0
      : Math.max(kbBrake, gpBrake);
    const handbrake = isHeldOnGrid || isAutoCoastStop ? false : (kbHandbrake || gpHandbrake);
    const brakeLightVal = Math.max(
      kbBrake,
      gpBrake,
      kbHandbrake || gpHandbrake ? 1 : 0,
      isAutoCoastStop && brake > 0.05 ? brake : 0
    );
    brakeLightRef.current = brakeLightVal;
    const isGamepadSteer = Math.abs(gpSteer) > 0.01;
    const rawSteer = isHeldOnGrid || isAutoCoastStop ? 0 : (isGamepadSteer ? gpSteer : (kbLeft - kbRight));
    const preSpeedRatio = Math.min(1, (Math.abs(preFwdSpeed) * 3.6) / 320);
    const isReturningOrCounter =
      Math.abs(rawSteer) < Math.abs(steerRef.current) - 0.01 ||
      (rawSteer !== 0 && Math.sign(rawSteer) !== Math.sign(steerRef.current));
    const steerLerpRate = isReturningOrCounter
      ? 18.0
      : isGamepadSteer
      ? 14.0 - 3.5 * preSpeedRatio
      : 9.5 - 3.8 * preSpeedRatio;
    steerRef.current = THREE.MathUtils.lerp(steerRef.current, rawSteer, Math.min(1, dt * steerLerpRate));
    visualSteerRef.current = steerRef.current * 0.42;

    // Safety net: check local window around cached spline index first, falling back to full scan only if needed
    let localRoadMinY = Infinity;
    const nSpline = spline ? spline.length : 0;
    if (nSpline > 0) {
      let bestSq = Infinity;
      let bestIdx = lastSplineIdxRef.current % nSpline;
      const win = Math.min(30, Math.floor(nSpline / 2));
      for (let off = -win; off <= win; off++) {
        const idx = (lastSplineIdxRef.current + off + nSpline) % nSpline;
        const sn = spline[idx];
        const dSq = (t.x - sn.x) ** 2 + (t.z - sn.y) ** 2;
        if (dSq < bestSq) {
          bestSq = dSq;
          bestIdx = idx;
        }
        if (dSq < localFloorCheckRadiusSq) {
          const sy = sn.z ?? 0;
          if (sy < localRoadMinY) localRoadMinY = sy;
        }
      }
      if (!Number.isFinite(localRoadMinY)) {
        for (let i = 0; i < nSpline; i += 2) {
          const sn = spline[i];
          const dSq = (t.x - sn.x) ** 2 + (t.z - sn.y) ** 2;
          if (dSq < bestSq) {
            bestSq = dSq;
            bestIdx = i;
          }
          if (dSq < localFloorCheckRadiusSq) {
            const sy = sn.z ?? 0;
            if (sy < localRoadMinY) localRoadMinY = sy;
          }
        }
      }
      lastSplineIdxRef.current = bestIdx;
    }
    const floorLimit = Number.isFinite(localRoadMinY) ? localRoadMinY - 2.2 : minSplineY - 2.5;
    if (t.y < floorLimit || t.y < minSplineY - 3.5) {
      recoverCarOnTrack(35);
      return;
    }

    // 4-Wheel Raycast Suspension (tuned per car class for realistic pitch/roll & -24 m/s^2 gravity)
    const mass = rb.mass();
    const restLength = presetConfig.suspensionTravel;
    const rayMaxLen = restLength + WHEEL_RAY_LIFT;
    const springStiffness = presetConfig.suspensionStiffness * mass;
    const springDamper = presetConfig.suspensionDamper * mass;
    let groundedWheels = 0;
    let validNormalCount = 0;
    let sumHitToi = 0;
    let detectedSurface: SurfaceType = 'TRACK';
    let worstTier = -1;
    tmpAvgNormal.set(0, 0, 0);

    for (let i = 0; i < WHEEL_MOUNTS.length; i++) {
      wheelHitData[i].grounded = false;
      const [mx, my, mz] = WHEEL_MOUNTS[i];
      tmpRayOrigin.set(mx, my, mz).applyQuaternion(tmpQuat).add(tmpPos);

      const ray = tmpWheelRays[i];
      ray.origin.x = tmpRayOrigin.x;
      ray.origin.y = tmpRayOrigin.y;
      ray.origin.z = tmpRayOrigin.z;
      ray.dir.x = tmpDown.x;
      ray.dir.y = tmpDown.y;
      ray.dir.z = tmpDown.z;

      // Exclude self rigid body and walls/cars from downward suspension raycast
      const hit = world.castRayAndGetNormal(
        ray,
        rayMaxLen,
        true,
        undefined,
        undefined,
        undefined,
        rb,
        wheelRayFilter
      );

      const hitToi = hit ? ((hit as any).timeOfImpact ?? (hit as any).toi) : undefined;
      if (typeof hitToi === 'number' && hitToi <= rayMaxLen) {
        const parentRb = hit.collider?.parent();
        const rawSurf = (parentRb?.userData as { surface?: unknown } | undefined)?.surface;
        if (rawSurf === 'WALL' || rawSurf === 'CAR') continue;

        groundedWheels++;
        sumHitToi += hitToi;
        const wh = wheelHitData[i];
        wh.grounded = true;
        wh.hx = tmpRayOrigin.x + tmpDown.x * hitToi;
        wh.hy = tmpRayOrigin.y + tmpDown.y * hitToi;
        wh.hz = tmpRayOrigin.z + tmpDown.z * hitToi;

        if (isSurfaceType(rawSurf)) {
          const tier = SURFACE_TIER[rawSurf];
          if (tier > worstTier) {
            worstTier = tier;
            detectedSurface = rawSurf;
          }
        }

        const compression = Math.max(0, rayMaxLen - hitToi);

        // Point velocity at wheel mount
        const rx = tmpRayOrigin.x - tmpPos.x;
        const ry = tmpRayOrigin.y - tmpPos.y;
        const rz = tmpRayOrigin.z - tmpPos.z;
        tmpPointVel.set(
          tmpVel.x + (tmpAngVel.y * rz - tmpAngVel.z * ry),
          tmpVel.y + (tmpAngVel.z * rx - tmpAngVel.x * rz),
          tmpVel.z + (tmpAngVel.x * ry - tmpAngVel.y * rx)
        );

        const velAlongUp = tmpPointVel.dot(tmpUp);
        const bumpStopForce = hitToi < 0.82 ? (0.82 - hitToi) * springStiffness * 2.2 : 0;
        const rawSpring = compression * springStiffness + bumpStopForce;
        const maxDampMag = (Math.abs(velAlongUp) / dt) * (mass * 0.25);
        const dampForce = Math.max(-maxDampMag, Math.min(maxDampMag, velAlongUp * springDamper));
        const springForce = Math.max(0, Math.min(mass * 95, rawSpring - dampForce));

        // Push along ground normal (when valid) instead of car local up so a pitched landing doesn't push backwards
        let pushX = tmpUp.x;
        let pushY = tmpUp.y;
        let pushZ = tmpUp.z;
        if (hit.normal && hit.normal.y >= 0.75) {
          const hnLen = Math.hypot(hit.normal.x, hit.normal.y, hit.normal.z) || 1;
          pushX = hit.normal.x / hnLen;
          pushY = hit.normal.y / hnLen;
          pushZ = hit.normal.z / hnLen;
        }

        const impulseScale = springForce * dt;
        rb.applyImpulseAtPoint(
          {
            x: pushX * impulseScale,
            y: pushY * impulseScale,
            z: pushZ * impulseScale,
          },
          { x: tmpRayOrigin.x, y: tmpRayOrigin.y, z: tmpRayOrigin.z },
          true
        );

        if (hit.normal) {
          let nx = hit.normal.x;
          let ny = hit.normal.y;
          let nz = hit.normal.z;
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen;
          ny /= nLen;
          nz /= nLen;
          if (nx * tmpUp.x + ny * tmpUp.y + nz * tmpUp.z < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
          }
          // Ignore bogus near-vertical sliver normals (> ~41° tilt)
          if (ny >= 0.75) {
            tmpAvgNormal.x += nx;
            tmpAvgNormal.y += ny;
            tmpAvgNormal.z += nz;
            validNormalCount++;
          }
        }
      }
    }

    const currentSurface: SurfaceType =
      worstTier >= 0 ? detectedSurface : groundedWheels > 0 ? 'GRASS' : 'TRACK';
    const currentTier = SURFACE_TIER[currentSurface];

    const forwardSpeed = tmpVel.dot(tmpForward);
    const lateralSpeed = tmpVel.dot(tmpRight);
    const speedKmh = Math.abs(forwardSpeed) * 3.6;
    const absLat = Math.abs(lateralSpeed);

    // Backup sudden-deceleration impact check (e.g. heavy wall scrape without CollisionEnter)
    const speedDrop = prevSpeedKmhRef.current - speedKmh;
    if (!isHeldOnGrid && speedDrop > 55 && brake === 0 && !handbrake && nowMs - lastCollisionTimeRef.current >= 900) {
      const dmg = Math.min(3.5, (speedDrop - 48) * 0.035);
      engineHealthRef.current = Math.max(35, engineHealthRef.current - dmg);
      lastCollisionTimeRef.current = nowMs;
      carSoundEngine.playImpact(Math.min(1, speedDrop / 140), 'wall');
    }

    // Universal aerodynamic slipstream (Vácuo) for ALL car classes
    let isDrafting = false;
    if (!isHeldOnGrid && speedKmh > 75 && forwardSpeed > 15) {
      const dots = nearbyCarDotsRef?.current;
      if (dots) {
        for (let di = 0; di < dots.length; di++) {
          const d = dots[di];
          if (d.isMe) continue;
          if (typeof d.y === 'number' && Math.abs(d.y - t.y) > 4.5) continue;
          const dx = d.x - t.x;
          const dz = d.z - t.z;
          const fwdDist = dx * tmpForward.x + dz * tmpForward.z;
          const latDist = Math.abs(dx * tmpRight.x + dz * tmpRight.z);
          if (fwdDist >= 4 && fwdDist <= 32 && latDist <= 3.8) {
            isDrafting = true;
            break;
          }
        }
      }
    }
    lastIsDraftingRef.current = isDrafting;
    const slipBoost = SLIPSTREAM_BOOST[carClass];
    const draftSpeedMult = isDrafting ? slipBoost.speedMult : 1.0;
    const draftAccelMult = isDrafting ? slipBoost.accelMult : 1.0;

    // F1 DRS (Drag Reduction System) - straights only, auto-closes on braking/steering/curves
    let drsAvailable = false;
    let drsActive = false;
    if (carClass === 'f1' && !isHeldOnGrid) {
      let maxLocalKappa = 0;
      const kappas = cornerCurvatureProfile.kappas;
      const kCount = kappas.length;
      const kStep = cornerCurvatureProfile.step;
      const L = mainArcSampler.totalLen;
      if (kCount > 0 && L > 25) {
        const sNow = prevTrackSRef.current;
        const spNow = mainArcSampler.sampleAt(sNow);
        const dirSign = spNow.tx * tmpForward.x + spNow.tz * tmpForward.z >= 0 ? 1 : -1;
        for (let d = 0; d <= 30; d += 6) {
          const sSamp = sNow + dirSign * d;
          if (!isClosedRef.current && (sSamp < 6 || sSamp > L - 6)) continue;
          const wrapped = isClosedRef.current ? ((sSamp % L) + L) % L : sSamp;
          const idx = isClosedRef.current
            ? ((Math.round(wrapped / kStep) % kCount) + kCount) % kCount
            : Math.max(0, Math.min(kCount - 1, Math.round(wrapped / kStep)));
          if (kappas[idx] > maxLocalKappa) maxLocalKappa = kappas[idx];
        }
      }
      drsAvailable =
        speedKmh >= 145 &&
        forwardSpeed > 35 &&
        brake < 0.05 &&
        !handbrake &&
        Math.abs(steerRef.current) < 0.28 &&
        currentTier === 0 &&
        maxLocalKappa < 0.0085;
      if (
        brake > 0.05 ||
        handbrake ||
        Math.abs(steerRef.current) > 0.36 ||
        currentTier >= 2 ||
        maxLocalKappa > 0.011 ||
        speedKmh < 120
      ) {
        drsRequestedRef.current = false;
      }
      drsActive = drsAvailable && drsRequestedRef.current;
    } else {
      drsRequestedRef.current = false;
    }
    drsAvailableRef.current = drsAvailable;
    drsActiveRef.current = drsActive;
    const drsSpeedMult = drsActive ? 1.09 : 1.0;
    const drsAccelMult = drsActive ? 1.10 : 1.0;

    // Formula E Energy, Regen, Attack Zone & Charge Zone updates
    let feSpeedMult = 1.0;
    let feAccelMult = 1.0;
    let feGripMult = 1.0;
    if (carClass === 'fe' && !isHeldOnGrid) {
      const inAttackZone =
        attackZones.length > 0 && isPointInsideZoneStrip(attackZones, t.x, t.y, t.z, 1.4);
      const inChargeZone =
        chargeZones.length > 0 && isPointInsideZoneStrip(chargeZones, t.x, t.y, t.z, 1.4);

      if (attackZoneCooldownRef.current > 0) {
        attackZoneCooldownRef.current = Math.max(0, attackZoneCooldownRef.current - dt);
      }
      if (inAttackZone && attackZoneCooldownRef.current <= 0) {
        attackModeRemainingRef.current = 10.0;
        attackZoneCooldownRef.current = 1.8;
        attackActivatePendingRef.current = true;
      } else if (attackModeRemainingRef.current > 0) {
        attackModeRemainingRef.current = Math.max(0, attackModeRemainingRef.current - dt);
      }
      const attackActive = attackModeRemainingRef.current > 0;

      let isCharging = false;
      let isRegenerating = false;
      if (inChargeZone) {
        batteryPctRef.current = Math.min(100, batteryPctRef.current + 18.0 * dt);
        isCharging = true;
      } else if (throttle > 0.08) {
        const speedNorm = Math.max(0, Math.min(1, speedKmh / presetConfig.maxSpeedKmh));
        const drain =
          0.62 *
          throttle *
          (0.45 + 0.55 * speedNorm) *
          (attackActive ? 1.22 : 1.0) *
          (isDrafting ? 0.55 : 1.0) *
          dt;
        batteryPctRef.current = Math.max(0, batteryPctRef.current - drain);
      }

      if (!inChargeZone && speedKmh > 25) {
        if (brake > 0.08) {
          batteryPctRef.current = Math.min(
            100,
            batteryPctRef.current + 2.8 * brake * Math.min(1, speedKmh / 120) * dt
          );
          isRegenerating = true;
        } else if (throttle < 0.05 && speedKmh > 40) {
          batteryPctRef.current = Math.min(
            100,
            batteryPctRef.current + 1.35 * Math.min(1, speedKmh / 160) * dt
          );
          isRegenerating = true;
        }
      }

      lastIsChargingRef.current = isCharging;
      lastIsRegeneratingRef.current = isRegenerating;

      const ecoMult = batteryPctRef.current <= 0.5 ? 0.55 : 1.0;
      feSpeedMult = ecoMult * (attackActive ? 1.14 : 1.0);
      feAccelMult = ecoMult * (attackActive ? 1.22 : 1.0);
      feGripMult = attackActive ? 1.12 : 1.0;
    } else {
      lastIsChargingRef.current = false;
      lastIsRegeneratingRef.current = false;
    }

    if (isHeldOnGrid) {
      // Lock horizontal movement & rotation on grid while keeping post-impulse suspension vertical velocity
      const postSpringLv = rb.linvel();
      rb.setLinvel({ x: 0, y: Math.max(-4, Math.min(4, postSpringLv.y)), z: 0 }, true);
      rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
    } else if (groundedWheels > 0) {
      if (validNormalCount > 0) {
        tmpAvgNormal.normalize();
        if (tmpAvgNormal.y < 0.82) {
          tmpAvgNormal.lerp(tmpWorldUp, 0.7).normalize();
        }
      } else {
        tmpAvgNormal.copy(tmpWorldUp);
      }

      // Project forward along road plane so car climbs steep hills cleanly!
      tmpRoadForward.copy(tmpForward).addScaledVector(tmpAvgNormal, -tmpForward.dot(tmpAvgNormal)).normalize();

      // Mechanical wear updates (engine floored at 35%, tires at 20%)
      if (speedKmh > 3) {
        const speedNorm = Math.min(1.2, speedKmh / 50);
        const engineWear = ENGINE_WEAR_PER_SEC[currentSurface] * speedNorm;
        if (engineWear > 0) {
          engineHealthRef.current = Math.max(35, engineHealthRef.current - engineWear * dt);
        }

        const isDriftOrRally = carClass === 'rally' || carClass === 'drift';
        const offTrackTireScale = carClass === 'rally' ? 0.60 : 1.0;
        const slipTireScale = isDriftOrRally ? 0.55 : 1.0;

        let tireWear = currentSurface === 'TRACK'
          ? 0.025 * Math.min(1.5, speedKmh / 200)
          : TIRE_SURFACE_WEAR_PER_SEC[currentSurface] * speedNorm * offTrackTireScale;
        if (brake > 0.15 && forwardSpeed > 5) {
          tireWear += 0.32 * brake * Math.min(1.5, speedKmh / 140);
        }
        if (absLat > 5.5) {
          tireWear += 0.50 * Math.min(1.8, (absLat - 5.5) / 10) * slipTireScale;
        }
        if (handbrake && speedKmh > 15) {
          tireWear += 0.40 * slipTireScale;
        }
        tireHealthRef.current = Math.max(20, tireHealthRef.current - tireWear * dt);
      }

      const engineSpeedMult = 0.45 + 0.55 * (engineHealthRef.current / 100);
      const engineAccelMult = 0.60 + 0.40 * (engineHealthRef.current / 100);
      const tireGripMult = 0.40 + 0.60 * (tireHealthRef.current / 100);
      const tireBrakeMult = 0.55 + 0.45 * (tireHealthRef.current / 100);
      const tireWornT = tireHealthRef.current < 45 ? Math.min(1, (45 - tireHealthRef.current) / 25) : 0;
      const tireTopSpeedMult = 1.0 - 0.30 * tireWornT; // At 20% tires, wheelspin caps top speed to 70%
      const tireAccelMult = 1.0 - 0.28 * tireWornT;
      const effectiveMaxSpeedKmh = presetConfig.maxSpeedKmh * engineSpeedMult * tireTopSpeedMult * feSpeedMult * draftSpeedMult * drsSpeedMult;
      const effectiveMaxSpeedMs = effectiveMaxSpeedKmh / 3.6;

      // Off-track speed penalty: -5% per layer from White (-5%) through Gravel (-30%)
      let activeCapMs = effectiveMaxSpeedMs;
      if (currentTier === 0) {
        excursionMaxTierRef.current = 0;
        excursionEntrySpeedMsRef.current = 0;
      } else {
        if (excursionMaxTierRef.current === 0) {
          excursionEntrySpeedMsRef.current = Math.abs(forwardSpeed);
        }
        if (currentTier > excursionMaxTierRef.current) {
          excursionMaxTierRef.current = currentTier;
        }
        const penaltyFactor = 1.0 - 0.05 * currentTier;
        const surfaceMaxMs = effectiveMaxSpeedMs * penaltyFactor;
        const entryTargetMs = excursionEntrySpeedMsRef.current * (1.0 - 0.05 * excursionMaxTierRef.current);
        activeCapMs = excursionEntrySpeedMsRef.current > 8 ? Math.min(surfaceMaxMs, entryTargetMs) : surfaceMaxMs;
      }

      const handling = CLASS_HANDLING[carClass];
      const aeroSpeedRatio = Math.min(1.4, speedKmh / 300);
      const surfaceGripMult = Math.max(
        0.42,
        1.0 - (1.0 - SURFACE_GRIP_BASE[currentSurface]) * handling.offTrackGripScale
      );
      const brakeSurfaceMult = Math.max(0.55, surfaceGripMult);
      const maxBrakeDecel =
        (39.0 * presetConfig.brakeForce + handling.aeroBrakeAt300 * aeroSpeedRatio * aeroSpeedRatio) *
        tireBrakeMult *
        brakeSurfaceMult;

      // Acceleration / Braking / Reverse + Off-track speed cap
      let driveAccel = 0;
      const absFwd = Math.abs(forwardSpeed);
      if (currentTier > 0 && absFwd > activeCapMs + 0.15) {
        const excess = absFwd - activeCapMs;
        const capDecel = Math.min(excess / Math.max(dt, 0.001), 18 + excess * 4.5);
        driveAccel = -Math.sign(forwardSpeed || 1) * capDecel;
        if (brake > 0 && forwardSpeed > 1.5) {
          const manualBrake = -brake * maxBrakeDecel;
          if (manualBrake < driveAccel) driveAccel = manualBrake;
        }
      } else {
        if (throttle > 0) {
          const maxDriveAccel = throttle * presetConfig.accelForce * engineAccelMult * tireAccelMult * feAccelMult * draftAccelMult * drsAccelMult;
          if (forwardSpeed < activeCapMs) {
            const capAccel = Math.max(0, (activeCapMs - forwardSpeed) * 6.0 + Math.max(0, forwardSpeed) * 0.03);
            driveAccel = Math.min(maxDriveAccel, capAccel);
          } else {
            driveAccel = Math.max(-18, (activeCapMs - forwardSpeed) * 3.0);
          }
        } else if (brake > 0) {
          if (forwardSpeed > 1.5) {
            driveAccel = -brake * maxBrakeDecel;
          } else if (speedKmh < 70) {
            driveAccel = -brake * presetConfig.reverseForce * engineAccelMult * tireAccelMult;
          }
        }
        if (handbrake && forwardSpeed > 1.5) {
          driveAccel -= 11.5 * tireBrakeMult * brakeSurfaceMult;
        }
        if (currentTier === 0 && throttle === 0 && speedKmh > effectiveMaxSpeedKmh + 1) {
          driveAccel -= (speedKmh - effectiveMaxSpeedKmh) * 0.35;
        }
        // Realistic coasting: mild rolling resistance + engine braking + quadratic aerodynamic drag
        if (throttle === 0 && brake === 0) {
          if (absFwd > 0.35) {
            const rollingAndEngine = 0.55 + absFwd * 0.012;
            const aeroDrag = handling.aeroDragCoeff * forwardSpeed * absFwd * (drsActive ? 0.65 : 1.0);
            driveAccel -= Math.sign(forwardSpeed) * rollingAndEngine + aeroDrag;
          } else {
            driveAccel -= forwardSpeed * 2.0;
          }
        }
      }

      const defaultClassGrip = CAR_CLASS_DEFAULTS[carClass].lateralGrip;
      const effectiveLateralGrip = presetConfig.lateralGrip * presetConfig.presetGripScale;
      const gripRatio = Math.max(0.5, effectiveLateralGrip / Math.max(0.1, defaultClassGrip));
      // Smooth monotonic grip curve across the full slider (no cliff below midpoint)
      const maxLatAccel =
        (handling.baseMaxLatAccel + handling.aeroLatAccelAt300 * aeroSpeedRatio * aeroSpeedRatio) *
        Math.pow(gripRatio, 0.75) *
        tireGripMult *
        surfaceGripMult *
        feGripMult *
        (handbrake ? 0.58 : 1.0);

      // Induced scrub drag when sliding laterally
      if (Math.abs(lateralSpeed) > 1.5 && forwardSpeed > 2) {
        driveAccel -= Math.abs(lateralSpeed) * handling.scrubDrag;
      }

      // Lateral tire grip capped by class mechanical + aerodynamic friction limit
      const horizSpeed = Math.hypot(forwardSpeed, lateralSpeed);
      const slipAngle = horizSpeed > 2.5 ? Math.atan2(lateralSpeed, Math.max(2.5, Math.abs(forwardSpeed))) : 0;
      const absSlip = Math.abs(slipAngle);
      const slipScaleFromSlider = 1.0 / Math.pow(gripRatio, 0.75);
      const maxSlipRad = Math.min(
        0.88,
        handling.maxDriftAngleRad * presetConfig.presetDriftAngleScale * slipScaleFromSlider + (handbrake ? 0.22 : 0)
      );

      // Progressive lateral bite assist near/above drift envelope so slides carve around corners instead of washing out
      const slipBiteBoost = absSlip > maxSlipRad * 0.7 ? 1.0 + Math.min(0.65, (absSlip - maxSlipRad * 0.7) * 1.4) : 1.0;
      const baseGrip =
        (handbrake ? effectiveLateralGrip * 0.45 : effectiveLateralGrip * slipBiteBoost) *
        tireGripMult *
        feGripMult;
      const activeGrip = baseGrip * surfaceGripMult;
      const rawLatAccel = -lateralSpeed * activeGrip;
      const clampedLatAccel = Math.max(-maxLatAccel, Math.min(maxLatAccel, rawLatAccel));
      const gravitySide = -24.0 * tmpRight.y;
      const lateralAccel = clampedLatAccel - gravitySide;

      const fx = (tmpRoadForward.x * driveAccel + tmpRight.x * lateralAccel) * mass * dt;
      const fy = (tmpRoadForward.y * driveAccel + tmpRight.y * lateralAccel) * mass * dt;
      const fz = (tmpRoadForward.z * driveAccel + tmpRight.z * lateralAccel) * mass * dt;

      rb.applyImpulse({ x: fx, y: fy, z: fz }, true);

      // Physics-bound speed-sensitive steering with drift slip-angle envelope & caster self-alignment
      const speedFactor = Math.min(1.0, horizSpeed / 4.0);
      const highSpeedDamp = 1.0 - Math.min(0.45, (speedKmh / 420) * 0.45);
      const reverseDir = forwardSpeed < -0.5 ? -1 : 1;
      const steerVal = steerRef.current;
      const shapedSteer = isGamepadSteer
        ? steerVal
        : Math.sign(steerVal) * (0.62 * Math.abs(steerVal) + 0.38 * steerVal * steerVal);
      const rawYaw = shapedSteer * presetConfig.steerRate * highSpeedDamp * speedFactor * reverseDir;
      const effectiveYawHeadroom = Math.max(0.96, handling.yawGripHeadroom / Math.pow(gripRatio, 0.45));
      const physMaxYaw = (maxLatAccel * effectiveYawHeadroom) / Math.max(9.0, horizSpeed);
      const maxAllowedYaw = physMaxYaw * (handbrake ? 1.38 : 1.0);
      let targetSteerYaw = Math.max(-maxAllowedYaw, Math.min(maxAllowedYaw, rawYaw));

      let combinedYaw = targetSteerYaw;
      if (forwardSpeed > 2.0) {
        // Left turn (yaw > 0) produces lateralSpeed < 0 -> slipAngle < 0.
        // Thus targetSteerYaw * slipAngle < 0 means steering deeper into the slide.
        const deepeningSlide = targetSteerYaw * slipAngle < 0;
        if (deepeningSlide && absSlip > maxSlipRad * 0.45) {
          const tLimit = Math.min(1, (absSlip - maxSlipRad * 0.45) / Math.max(0.08, maxSlipRad * 0.55));
          const steadyCornerYaw = (maxLatAccel * 0.92) / Math.max(9.0, horizSpeed);
          const allowedDeepenYaw = THREE.MathUtils.lerp(maxAllowedYaw, steadyCornerYaw, tLimit);
          if (Math.abs(targetSteerYaw) > allowedDeepenYaw) {
            targetSteerYaw = Math.sign(targetSteerYaw) * allowedDeepenYaw;
          }
        }
        const steerEffort = Math.min(1, Math.abs(steerVal));
        const passiveAlign = handling.selfAlignStrength * presetConfig.presetAlignScale * (1.0 - 0.65 * steerEffort);
        const excessSlip = Math.max(0, absSlip - maxSlipRad);
        const overSlipAlign = excessSlip > 0 ? Math.sign(slipAngle) * excessSlip * 4.5 : 0;
        const alignYaw = slipAngle * passiveAlign + overSlipAlign;
        const maxTotalYaw = Math.max(maxAllowedYaw * 1.35, 2.2);
        combinedYaw = Math.max(-maxTotalYaw, Math.min(maxTotalYaw, targetSteerYaw + alignYaw));
      }

      // Prevent forced steering yaw from torquing the rear/side through a wall right after impact
      const targetYawRate =
        nowMs - lastWallContactMsRef.current < 160 ? combinedYaw * 0.25 : combinedYaw;

      tmpRollError.crossVectors(tmpUp, tmpAvgNormal);
      tmpNextAngVel
        .set(0, 0, 0)
        .addScaledVector(tmpUp, targetYawRate)
        .addScaledVector(tmpRollError, 6.5);

      rb.setAngvel({ x: tmpNextAngVel.x, y: tmpNextAngVel.y, z: tmpNextAngVel.z }, true);
    } else {
      // Airborne upright stabilization + gentle pitch/roll damping for clean jump landings
      tmpUprightError.crossVectors(tmpUp, tmpWorldUp);
      rb.applyTorqueImpulse(
        {
          x: tmpUprightError.x * 8.0 * mass * dt,
          y: tmpUprightError.y * 8.0 * mass * dt,
          z: tmpUprightError.z * 8.0 * mass * dt,
        },
        true
      );
      rb.setAngvel(
        {
          x: av.x * 0.94,
          y: av.y * 0.98,
          z: av.z * 0.94,
        },
        true
      );
    }

    // 8-ray wall perimeter & predictive anti-tunneling guard (prevents side/rear/high-speed wall pass-through)
    if (!isHeldOnGrid) {
      const tNow = rb.translation();
      const lvNow = rb.linvel();
      const horizSpeed = Math.hypot(lvNow.x, lvNow.z);
      const lookahead = Math.min(2.2, horizSpeed * dt * 1.35);

      tmpWallRayOrigin.set(0, 0.88, 0).applyQuaternion(tmpQuat).add(tmpPos);
      tmpWallRay.origin.x = tmpWallRayOrigin.x;
      tmpWallRay.origin.y = tmpWallRayOrigin.y;
      tmpWallRay.origin.z = tmpWallRayOrigin.z;

      let posDirty = false;
      let velDirty = false;
      let hitWallThisStep = false;
      let nextX = tNow.x;
      let nextZ = tNow.z;
      let nextVx = lvNow.x;
      let nextVz = lvNow.z;

      for (let wi = 0; wi < WALL_PERIMETER_RAYS.length; wi++) {
        const spec = WALL_PERIMETER_RAYS[wi];
        tmpWallRayDir.set(spec.lx, 0, spec.lz).applyQuaternion(tmpQuat).normalize();
        tmpWallRay.dir.x = tmpWallRayDir.x;
        tmpWallRay.dir.y = tmpWallRayDir.y;
        tmpWallRay.dir.z = tmpWallRayDir.z;

        const wallHit = world.castRayAndGetNormal(
          tmpWallRay,
          spec.extent + lookahead,
          true,
          undefined,
          undefined,
          undefined,
          rb,
          wallRayFilter
        );
        const wToi = wallHit ? ((wallHit as any).timeOfImpact ?? (wallHit as any).toi) : undefined;
        if (typeof wToi !== 'number') continue;

        let nx = wallHit.normal?.x ?? -tmpWallRayDir.x;
        let nz = wallHit.normal?.z ?? -tmpWallRayDir.z;
        const nLen = Math.hypot(nx, nz);
        if (nLen > 1e-4) {
          nx /= nLen;
          nz /= nLen;
        } else {
          const dLen = Math.hypot(tmpWallRayDir.x, tmpWallRayDir.z) || 1;
          nx = -tmpWallRayDir.x / dLen;
          nz = -tmpWallRayDir.z / dLen;
        }
        // Ensure normal points from wall back toward the car
        if (nx * tmpWallRayDir.x + nz * tmpWallRayDir.z > 0) {
          nx = -nx;
          nz = -nz;
        }

        const vn = nextVx * nx + nextVz * nz;
        if (wToi < spec.extent) {
          const pen = Math.min(1.8, spec.extent - wToi + 0.02);
          nextX += nx * pen;
          nextZ += nz * pen;
          posDirty = true;
          hitWallThisStep = true;
          if (vn < 0) {
            nextVx -= nx * (vn * 1.12);
            nextVz -= nz * (vn * 1.12);
            velDirty = true;
          }
        } else if (vn < -0.5) {
          const distToWall = wToi - spec.extent;
          if (-vn * dt > distToWall) {
            const safeVn = -(distToWall / dt) * 0.45;
            const deltaVn = safeVn - vn;
            nextVx += nx * deltaVn;
            nextVz += nz * deltaVn;
            velDirty = true;
            hitWallThisStep = true;
          }
        }
      }

      if (posDirty) {
        rb.setTranslation({ x: nextX, y: tNow.y, z: nextZ }, true);
      }
      if (velDirty) {
        rb.setLinvel({ x: nextVx, y: lvNow.y, z: nextVz }, true);
      }
      if (hitWallThisStep) {
        lastWallContactMsRef.current = nowMs;
        const curAv = rb.angvel();
        rb.setAngvel({ x: curAv.x * 0.6, y: curAv.y * 0.25, z: curAv.z * 0.6 }, true);
      }
    }

    // Lap timing & unwrapped distance progress (counts main straight AND Pit-Box lane crossings!)
    if (!isHeldOnGrid && spline && spline.length >= 6) {
      const L = mainArcSampler.totalLen;
      let crossedStartByS = false;
      if (L > 20) {
        const prevS = prevTrackSRef.current;
        const currS = mainArcSampler.nearestS(t.x, t.z);
        let ds = currS - prevS;
        if (isClosedRef.current) {
          if (ds < -L * 0.5) ds += L;
          else if (ds > L * 0.5) ds -= L;
        }
        unwrappedDistRef.current += ds;
        prevTrackSRef.current = currS;

        if (currS >= L * 0.20 && currS <= L * 0.60) {
          passedCp1Ref.current = true;
        }
        if (passedCp1Ref.current && currS >= L * 0.55 && currS <= L * 0.92) {
          passedCp2Ref.current = true;
        }
        crossedStartByS = isClosedRef.current && prevS > L * 0.75 && currS < L * 0.25;
      }

      const startPt = spline[0];
      const midPt = spline[Math.floor(spline.length / 2)];
      const startHalfW = (startPt.width || 18) * 0.75;
      const dStart = Math.hypot(t.x - startPt.x, t.z - startPt.y);
      const dMid = Math.hypot(t.x - midPt.x, t.z - midPt.y);

      if (dMid < Math.max(18, (midPt.width || 18) * 1.1)) {
        passedMidRef.current = true;
      }
      const nearStart = dStart < Math.max(14, startHalfW);
      const crossedStart =
        isClosedRef.current && L > 50 ? crossedStartByS : nearStart && !wasAtStartRef.current;
      if (crossedStart && (passedCp2Ref.current || passedMidRef.current) && !finishedRef.current) {
        const now = performance.now();
        const elapsed = now - lapStartRef.current;
        if (elapsed > 3000) {
          lastLapRef.current = elapsed;
          const isNewBest = bestLapRef.current === null || elapsed < bestLapRef.current;
          if (isNewBest) {
            bestLapRef.current = elapsed;
          }
          completedLapsRef.current += 1;
          passedMidRef.current = false;
          passedCp1Ref.current = false;
          passedCp2Ref.current = false;
          const lapLimit = totalLapsRef.current;
          if (lapLimit && completedLapsRef.current >= lapLimit) {
            finishedRef.current = true;
            finishTimeMsRef.current = Math.max(1000, now - raceGoTimestampRef.current);
            lapNumberRef.current = lapLimit;
          } else {
            lapNumberRef.current += 1;
            lapStartRef.current = now;
          }
          carSoundEngine.playLapChime(isNewBest, finishedRef.current);
          forceNetEmitRef.current = true;
        }
      }
      wasAtStartRef.current = nearStart;
    }

    // Pit-Stop 50m Yellow Box Detection & 3-second Repair / Pit Boost Countdown
    const inPitBoxZone =
      pitStopZones.length > 0 && isPointInsideZoneStrip(pitStopZones, t.x, t.y, t.z, 1.5);

    let pitStopStatus: PitStopStatus = 'none';
    if (nowMs < pitStopDoneUntilRef.current) {
      pitStopStatus = 'done';
    } else if (inPitBoxZone) {
      const needsPit =
        engineHealthRef.current < 99.9 ||
        tireHealthRef.current < 99.9 ||
        (carClass === 'fe' && batteryPctRef.current < 99.5);
      if (!needsPit) {
        pitStopTimerRef.current = 0;
        pitStopStatus = 'full';
      } else if (speedKmh < 4.5) {
        pitStopTimerRef.current += dt;
        pitStopStatus = 'repairing';
        if (carClass === 'fe') {
          batteryPctRef.current = Math.min(100, batteryPctRef.current + 36 * dt);
        }
        if (pitStopTimerRef.current >= 3.0) {
          engineHealthRef.current = 100;
          tireHealthRef.current = 100;
          if (carClass === 'fe') batteryPctRef.current = 100;
          pitStopTimerRef.current = 0;
          pitStopDoneUntilRef.current = nowMs + 2500;
          pitStopStatus = 'done';
        }
      } else {
        pitStopTimerRef.current = 0;
        pitStopStatus = 'slow_down';
      }
    } else {
      pitStopTimerRef.current = 0;
    }

    if (!isHeldOnGrid && tmpUp.y < 0.25 && speedKmh < 20) {
      flippedSecRef.current += dt;
    } else {
      flippedSecRef.current = 0;
    }
    const isFlippedNow = flippedSecRef.current >= 0.45;
    prevSpeedKmhRef.current = speedKmh;

    // Next-corner speed advisor (green = safe, yellow = braking point / limit, red = too fast for upcoming corner)
    let cornerWarning: CornerWarningLevel = 'green';
    const trackLenForLookahead = mainArcSampler.totalLen;
    if (!isHeldOnGrid && trackLenForLookahead > 25 && speedKmh >= 35 && forwardSpeed > 4) {
      const vCurr = forwardSpeed;
      const handling = CLASS_HANDLING[carClass];
      const defaultClassGrip = CAR_CLASS_DEFAULTS[carClass].lateralGrip;
      const gripRatio = Math.max(0.5, presetConfig.lateralGrip / Math.max(0.1, defaultClassGrip));
      const tireGripMult = 0.40 + 0.60 * (tireHealthRef.current / 100);
      const tireBrakeMult = 0.50 + 0.50 * (tireHealthRef.current / 100);
      const aeroNow = Math.min(1.4, vCurr / 83.33);
      const effBrakeDecel = Math.max(
        10,
        (presetConfig.brakeForce * 28.0 + handling.aeroBrakeAt300 * aeroNow * aeroNow * 0.5) * tireBrakeMult * 0.82
      );

      const sNow = prevTrackSRef.current;
      const spNow = mainArcSampler.sampleAt(sNow);
      const dirSign = spNow.tx * tmpForward.x + spNow.tz * tmpForward.z >= 0 ? 1 : -1;
      const horizon = Math.min(260, Math.max(45, (vCurr * vCurr) / (2 * effBrakeDecel) + 38));
      let minSafeSpeedNow = Infinity;

      const kappas = cornerCurvatureProfile.kappas;
      const kCount = kappas.length;
      const kStep = cornerCurvatureProfile.step;
      for (let d = 8; d <= horizon && kCount > 0; d += 8) {
        const sSample = sNow + dirSign * d;
        if (!isClosedRef.current && (sSample < 6 || sSample > trackLenForLookahead - 6)) continue;
        const rawIdx = Math.round((isClosedRef.current ? ((sSample % trackLenForLookahead) + trackLenForLookahead) % trackLenForLookahead : sSample) / kStep);
        const kIdx = isClosedRef.current ? ((rawIdx % kCount) + kCount) % kCount : Math.max(0, Math.min(kCount - 1, rawIdx));
        const kappa = kappas[kIdx];
        if (kappa <= 0.0025) continue;

        // 2-step fixed-point estimate for max cornering speed with aero downforce
        let vCorner = Math.sqrt(
          (handling.baseMaxLatAccel * Math.pow(gripRatio, 0.75) * tireGripMult) / kappa
        );
        const aeroC = Math.min(1.3, vCorner / 83.33);
        const latAtCorner =
          (handling.baseMaxLatAccel + handling.aeroLatAccelAt300 * aeroC * aeroC) *
          Math.pow(gripRatio, 0.75) *
          tireGripMult;
        vCorner = Math.sqrt(latAtCorner / kappa);

        const brakeDistAvail = Math.max(0, d - 6);
        const vSafeNow = Math.sqrt(vCorner * vCorner + 2 * effBrakeDecel * brakeDistAvail);
        if (vSafeNow < minSafeSpeedNow) minSafeSpeedNow = vSafeNow;
      }

      if (Number.isFinite(minSafeSpeedNow)) {
        if (vCurr > minSafeSpeedNow * 1.02) {
          cornerWarning = 'red';
        } else if (vCurr > minSafeSpeedNow * 0.87) {
          cornerWarning = 'yellow';
        }
      }
    }
    lastCornerWarningRef.current = cornerWarning;

    lastGroundedWheelsRef.current = groundedWheels;
    lastSumHitToiRef.current = sumHitToi;
    lastForwardSpeedRef.current = forwardSpeed;
    lastLateralSpeedRef.current = lateralSpeed;
    lastSpeedKmhRef.current = speedKmh;
    lastCurrentSurfaceRef.current = currentSurface;
    lastCurrentTierRef.current = currentTier;
    lastThrottleRef.current = throttle;
    lastBrakeRef.current = brake;
    lastHandbrakeRef.current = handbrake;
    lastInPitBoxZoneRef.current = inPitBoxZone;
    lastPitStopStatusRef.current = pitStopStatus;
    lastIsFlippedRef.current = isFlippedNow;
    lastIsHeldOnGridRef.current = isHeldOnGrid;
    physicsSteppedRef.current = true;
  });

  useFrame((state, delta) => {
    const rb = rbRef.current;
    if (!rb) return;

    const visDt = Math.min(delta, 0.05);
    const nowMs = performance.now();

    const groundedWheels = lastGroundedWheelsRef.current;
    const sumHitToi = lastSumHitToiRef.current;
    const forwardSpeed = lastForwardSpeedRef.current;
    const lateralSpeed = lastLateralSpeedRef.current;
    const speedKmh = lastSpeedKmhRef.current;
    const currentSurface = lastCurrentSurfaceRef.current;
    const currentTier = lastCurrentTierRef.current;
    const throttle = lastThrottleRef.current;
    const brake = lastBrakeRef.current;
    const handbrake = lastHandbrakeRef.current;
    const inPitBoxZone = lastInPitBoxZoneRef.current;
    const pitStopStatus = lastPitStopStatusRef.current;
    const isFlippedNow = lastIsFlippedRef.current;
    const isHeldOnGrid = lastIsHeldOnGridRef.current;
    const recoveryNoticeActive = nowMs < recoveryNoticeUntilRef.current;

    if (pitStopStatus === 'repairing') {
      pitGunAccRef.current += visDt;
      if (pitGunAccRef.current >= 0.68 || prevPitStatusRef.current !== 'repairing') {
        pitGunAccRef.current = 0;
        carSoundEngine.playPitWheelGun();
      }
    } else {
      pitGunAccRef.current = 0;
    }
    if (pitStopStatus === 'done' && prevPitStatusRef.current !== 'done') {
      carSoundEngine.playPitComplete();
    }
    prevPitStatusRef.current = pitStopStatus;

    attackModeActiveRef.current = carClass === 'fe' && attackModeRemainingRef.current > 0;
    if (attackActivatePendingRef.current) {
      attackActivatePendingRef.current = false;
      carSoundEngine.playAttackModeActivate();
    }
    if (carClass === 'fe' && lastIsChargingRef.current) {
      carSoundEngine.playChargePulse();
    }

    const ac = carSoundEngine.update({
      active: isRaceActiveRef.current,
      carClass,
      speedKmh,
      forwardSpeed,
      lateralSpeed,
      maxSpeedKmh: presetConfig.maxSpeedKmh,
      throttle,
      brake,
      handbrake,
      grounded: groundedWheels > 0,
      surface: currentSurface,
      tireHealth: tireHealthRef.current,
      engineHealth: engineHealthRef.current,
      isHeldOnGrid,
      tunnelBlend: tunnelBlendRef.current,
      cameraMode,
      dt: visDt,
      isRegenerating: lastIsRegeneratingRef.current,
      attackModeActive: attackModeActiveRef.current,
    });
    gearRef.current = ac.gear;
    rpmNormRef.current = ac.rpmNorm;

    // Visual wheel spin, chassis weight-transfer pitch/roll & tire bottom flush lock
    wheelRollRef.current += forwardSpeed * visDt * 1.5;
    if (visualGroupRef.current) {
      const tireBottom = carClass === 'f1' || carClass === 'fe' ? -0.06 : -0.02;
      if (groundedWheels > 0) {
        const avgToi = sumHitToi / groundedWheels;
        const groundLocalY = WHEEL_RAY_ORIGIN_Y - avgToi;
        const targetVisY = groundLocalY - tireBottom + 0.005;
        visualGroupRef.current.position.y = THREE.MathUtils.lerp(visualGroupRef.current.position.y, targetVisY, 0.65);
      } else {
        visualGroupRef.current.position.y = THREE.MathUtils.lerp(visualGroupRef.current.position.y, 0.05, 0.15);
      }
      const flex = BODY_FLEX_BY_CLASS[carClass];
      const targetPitch = isHeldOnGrid
        ? 0
        : brake > 0.05
        ? brake * flex.pitchMax
        : -throttle * flex.pitchMax * 0.45;
      const targetRoll = isHeldOnGrid
        ? 0
        : THREE.MathUtils.clamp(
            lateralSpeed * 0.012 + steerRef.current * Math.min(1, speedKmh / 140) * flex.rollMax,
            -flex.rollMax,
            flex.rollMax
          );
      const flexAlpha = 1 - Math.exp(-10 * visDt);
      bodyPitchRef.current = THREE.MathUtils.lerp(bodyPitchRef.current, targetPitch, flexAlpha);
      bodyRollRef.current = THREE.MathUtils.lerp(bodyRollRef.current, targetRoll, flexAlpha);
      visualGroupRef.current.rotation.set(bodyPitchRef.current, 0, bodyRollRef.current);
    }

    // Update lightweight GPU-instanced particles (tire smoke, off-track dust, wall/F1 sparks)
    const pApi = particleApiRef.current;
    if (pApi && !isHeldOnGrid) {
      const absLatP = Math.abs(lateralSpeed);
      particleAccRef.current += visDt;
      if (particleAccRef.current >= 0.036 && groundedWheels > 0) {
        particleAccRef.current = 0;
        const rearSmoke =
          currentTier < 4 &&
          speedKmh > 14 &&
          (absLatP > 4.2 || (handbrake && speedKmh > 18) || (brake > 0.72 && forwardSpeed > 16));
        const offTrackDust = currentTier >= 4 && speedKmh > 20;
        if (rearSmoke || offTrackDust) {
          for (let wi = 2; wi <= 3; wi++) {
            const wh = wheelHitData[wi];
            if (!wh.grounded) continue;
            const spread = (Math.random() - 0.5) * 0.9;
            if (rearSmoke) {
              pApi.spawn(
                wh.hx + spread * 0.25,
                wh.hy + 0.16,
                wh.hz + spread * 0.25,
                (Math.random() - 0.5) * 1.4,
                0.7 + Math.random() * 0.7,
                (Math.random() - 0.5) * 1.4,
                0.45,
                2.1,
                0.55 + Math.random() * 0.22,
                0.86, 0.88, 0.90,
                0.52,
                0.5
              );
            } else {
              const isGrass = currentTier === 4;
              const isSand = currentTier === 5;
              const r = isGrass ? 0.38 : isSand ? 0.78 : 0.52;
              const g = isGrass ? 0.44 : isSand ? 0.64 : 0.48;
              const b = isGrass ? 0.24 : isSand ? 0.38 : 0.42;
              pApi.spawn(
                wh.hx + spread * 0.3,
                wh.hy + 0.18,
                wh.hz + spread * 0.3,
                (Math.random() - 0.5) * 2.2,
                0.9 + Math.random() * 1.0,
                (Math.random() - 0.5) * 2.2,
                0.5,
                2.4,
                0.5 + Math.random() * 0.25,
                r, g, b,
                0.58,
                -1.2
              );
            }
          }
        }
      }

      sparkAccRef.current += visDt;
      const wallSpark = nowMs - lastWallContactMsRef.current < 140 && speedKmh > 35;
      const f1FloorSpark =
        carClass === 'f1' &&
        groundedWheels >= 3 &&
        sumHitToi / Math.max(1, groundedWheels) < 0.84 &&
        speedKmh > 220;
      if (sparkAccRef.current >= 0.032 && (wallSpark || f1FloorSpark)) {
        sparkAccRef.current = 0;
        const tSp = rb.translation();
        const cnt = wallSpark ? 2 : 1;
        for (let si = 0; si < cnt; si++) {
          pApi.spawn(
            tSp.x + (Math.random() - 0.5) * 1.2,
            tSp.y + 0.28,
            tSp.z + (Math.random() - 0.5) * 1.2,
            (Math.random() - 0.5) * 9.0,
            2.2 + Math.random() * 3.8,
            (Math.random() - 0.5) * 9.0,
            0.22,
            0.05,
            0.20 + Math.random() * 0.14,
            1.0, 0.72, 0.22,
            0.95,
            -14.0
          );
        }
      }
    }

    // Advance GPU skid-mark shader clock & emit marks when physics stepped
    skidClockRef.current += visDt;
    const skidNow = skidClockRef.current;
    skidResources.mat.uniforms.uTime.value = skidNow;

    if (physicsSteppedRef.current) {
      physicsSteppedRef.current = false;
      let skidDirty = false;
      const skidHalfW = carClass === 'f1' || carClass === 'fe' ? 0.24 : 0.165;
      const absLat = Math.abs(lateralSpeed);
      const isBaldSpin = !isHeldOnGrid && tireHealthRef.current < 38 && throttle > 0.65 && speedKmh > 20;
      const isHeavyBrake = !isHeldOnGrid && brake > 0.65 && forwardSpeed > 12;

      for (let i = 0; i < WHEEL_MOUNTS.length; i++) {
        const wh = wheelHitData[i];
        const prev = prevWheelPosRef[i];
        if (isHeldOnGrid || !wh.grounded || speedKmh <= 10) {
          prev.valid = false;
          continue;
        }

        const isRear = i >= 2;
        let rawAlpha = 0;
        if (isRear) {
          if (absLat > 4.0) rawAlpha = Math.max(rawAlpha, Math.min(0.68, (absLat - 4.0) * 0.10 + 0.18));
          if (handbrake && speedKmh > 12) rawAlpha = Math.max(rawAlpha, 0.62);
          if (isHeavyBrake) rawAlpha = Math.max(rawAlpha, 0.45 * brake);
          if (isBaldSpin) rawAlpha = Math.max(rawAlpha, 0.36);
        } else {
          if (isHeavyBrake && speedKmh > 55) rawAlpha = Math.max(rawAlpha, 0.38 * brake);
          if (absLat > 7.5) rawAlpha = Math.max(rawAlpha, Math.min(0.50, (absLat - 7.5) * 0.08 + 0.15));
        }

        if (currentTier >= 4) rawAlpha = Math.min(rawAlpha, 0.42);
        if (rawAlpha <= 0.05) {
          prev.valid = false;
          continue;
        }

        const hx = wh.hx;
        const hy = wh.hy + 0.05;
        const hz = wh.hz;
        if (!prev.valid) {
          prev.valid = true;
          prev.x = hx;
          prev.y = hy;
          prev.z = hz;
          continue;
        }

        const dx = hx - prev.x;
        const dz = hz - prev.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 5.5) {
          prev.x = hx;
          prev.y = hy;
          prev.z = hz;
        } else if (dist >= 0.75) {
          const px = (-dz / dist) * skidHalfW;
          const pz = (dx / dist) * skidHalfW;
          const slot = skidHeadRef.current;
          const vBase = slot * 4;
          const pBase = vBase * 3;
          const posArr = skidResources.positions;

          posArr[pBase] = prev.x - px;
          posArr[pBase + 1] = prev.y;
          posArr[pBase + 2] = prev.z - pz;

          posArr[pBase + 3] = prev.x + px;
          posArr[pBase + 4] = prev.y;
          posArr[pBase + 5] = prev.z + pz;

          posArr[pBase + 6] = hx - px;
          posArr[pBase + 7] = hy;
          posArr[pBase + 8] = hz - pz;

          posArr[pBase + 9] = hx + px;
          posArr[pBase + 10] = hy;
          posArr[pBase + 11] = hz + pz;

          skidResources.birthTimes[vBase] = skidNow;
          skidResources.birthTimes[vBase + 1] = skidNow;
          skidResources.birthTimes[vBase + 2] = skidNow;
          skidResources.birthTimes[vBase + 3] = skidNow;

          skidResources.alphas[vBase] = rawAlpha;
          skidResources.alphas[vBase + 1] = rawAlpha;
          skidResources.alphas[vBase + 2] = rawAlpha;
          skidResources.alphas[vBase + 3] = rawAlpha;

          skidHeadRef.current = (slot + 1) % SKID_MAX_QUADS;
          prev.x = hx;
          prev.y = hy;
          prev.z = hz;
          skidDirty = true;
        }
      }

      if (skidDirty) {
        skidResources.posAttr.needsUpdate = true;
        skidResources.birthAttr.needsUpdate = true;
        skidResources.alphaAttr.needsUpdate = true;
      }
    }

    // Silky-smooth interpolated Camera tracking (reads Rapier-interpolated transform!)
    if (cameraMode === 'chase' || cameraMode === 'cockpit') {
      const bodyObj = visualGroupRef.current?.parent;
      if (bodyObj) {
        bodyObj.updateWorldMatrix(true, false);
        bodyObj.getWorldPosition(tmpCamCarPos);
        bodyObj.getWorldQuaternion(tmpCamCarQuat);
      } else {
        const t = rb.translation();
        const r = rb.rotation();
        tmpCamCarPos.set(t.x, t.y, t.z);
        tmpCamCarQuat.set(r.x, r.y, r.z, r.w);
      }
      tmpCamForward.set(0, 0, 1).applyQuaternion(tmpCamCarQuat).normalize();
      liveCarMotion.x = tmpCamCarPos.x;
      liveCarMotion.y = tmpCamCarPos.y;
      liveCarMotion.z = tmpCamCarPos.z;
      liveCarMotion.trackS = prevTrackSRef.current;
      liveCarMotion.speedMs = Math.max(0, forwardSpeed);
      liveCarMotion.active = true;

      if (cameraMode === 'chase') {
        const carTunnel =
          tunnelIndex.runs.length > 0
            ? detectCarTunnelState(tunnelIndex, tmpCamCarPos, tmpCamForward)
            : null;

        if (carTunnel?.status === 'inside') {
          tunnelBlendRef.current = THREE.MathUtils.lerp(
            tunnelBlendRef.current,
            1,
            1 - Math.exp(-8 * visDt)
          );
        } else if (carTunnel?.status === 'approaching') {
          tunnelBlendRef.current = THREE.MathUtils.lerp(
            tunnelBlendRef.current,
            carTunnel.blend,
            1 - Math.exp(-8 * visDt)
          );
        } else {
          tunnelBlendRef.current = THREE.MathUtils.lerp(
            tunnelBlendRef.current,
            0,
            1 - Math.exp(-4.5 * visDt)
          );
        }

        // Velocity look-ahead heading blend (keeps drift apexes visible!)
        const lvCam = rb.linvel();
        const horizSpd = Math.hypot(lvCam.x, lvCam.z);
        if (horizSpd > 8 && forwardSpeed > 2 && !isHeldOnGrid) {
          tmpVelDir.set(lvCam.x / horizSpd, tmpCamForward.y * 0.25, lvCam.z / horizSpd).normalize();
          const blendWeight = 0.25 + 0.35 * Math.min(1, Math.abs(lateralSpeed) / 14);
          tmpBlendFwd.copy(tmpCamForward).lerp(tmpVelDir, blendWeight).normalize();
        } else {
          tmpBlendFwd.copy(tmpCamForward);
        }
        camHeadingDirRef.current.lerp(tmpBlendFwd, 1 - Math.exp(-8 * visDt)).normalize();

        if (carTunnel) {
          computeTunnelChaseDesired(
            tmpCamCarPos,
            tmpCamCarQuat,
            carTunnel,
            tunnelBlendRef.current,
            tmpDesiredCam
          );
        } else {
          const blend = tunnelBlendRef.current;
          const backDist = THREE.MathUtils.lerp(OUTDOOR_CHASE_BACK, TUNNEL_BACK, blend);
          const heightOff = THREE.MathUtils.lerp(OUTDOOR_CHASE_HEIGHT, TUNNEL_HEIGHT, blend);
          tmpCamRight.set(camHeadingDirRef.current.x, 0, camHeadingDirRef.current.z);
          if (tmpCamRight.lengthSq() > 1e-5) {
            tmpCamRight.normalize();
          } else {
            tmpCamRight.copy(tmpCamForward);
          }
          tmpDesiredCam
            .copy(tmpCamCarPos)
            .addScaledVector(tmpCamRight, -backDist);
          tmpDesiredCam.y = tmpCamCarPos.y + heightOff;
        }

        if (camPosRef.current.lengthSq() === 0) camPosRef.current.copy(tmpDesiredCam);
        const camRate = 9 + 2 * tunnelBlendRef.current;
        const camAlpha = 1 - Math.exp(-camRate * visDt);
        camPosRef.current.lerp(tmpDesiredCam, camAlpha);

        if (tunnelIndex.runs.length > 0) {
          clampCameraInsideTunnels(tunnelIndex, camPosRef.current, tmpCamCarPos, carTunnel);
        }

        tmpCamPivot.copy(tmpCamCarPos);
        tmpCamPivot.y = tmpCamCarPos.y + 1.35;
        tmpCamRayDir.subVectors(camPosRef.current, tmpCamPivot);
        const rayDist = tmpCamRayDir.length();
        if (rayDist > 0.5) {
          tmpCamRayDir.divideScalar(rayDist);
          tmpCamRay.origin.x = tmpCamPivot.x;
          tmpCamRay.origin.y = tmpCamPivot.y;
          tmpCamRay.origin.z = tmpCamPivot.z;
          tmpCamRay.dir.x = tmpCamRayDir.x;
          tmpCamRay.dir.y = tmpCamRayDir.y;
          tmpCamRay.dir.z = tmpCamRayDir.z;
          try {
            const hit = world.castRay(
              tmpCamRay,
              rayDist,
              true,
              undefined,
              undefined,
              undefined,
              rb,
              cameraRayFilter
            );
            const hitToi = hit ? ((hit as any).timeOfImpact ?? (hit as any).toi) : undefined;
            if (typeof hitToi === 'number' && hitToi >= 0 && hitToi < rayDist) {
              camPosRef.current
                .copy(tmpCamPivot)
                .addScaledVector(tmpCamRayDir, Math.max(2.0, hitToi - 0.85));
            }
          } catch {
            // Ignore raycast errors before Rapier world is ready
          }
        }

        const lookAhead = 8;
        tmpLookUpOffset.set(0, THREE.MathUtils.lerp(1.5, 1.25, tunnelBlendRef.current), 0);
        tmpLookTarget
          .copy(tmpCamCarPos)
          .addScaledVector(camHeadingDirRef.current, lookAhead)
          .add(tmpLookUpOffset);
        if (camLookRef.current.lengthSq() === 0) camLookRef.current.copy(tmpLookTarget);
        const lookAlpha = 1 - Math.exp(-12 * visDt);
        camLookRef.current.lerp(tmpLookTarget, lookAlpha);

        const speedFrac = Math.max(0, Math.min(1, (speedKmh - 60) / 260));
        const targetFov = 50 + 15 * Math.pow(speedFrac, 1.25);
        camFovRef.current = THREE.MathUtils.lerp(camFovRef.current, targetFov, 1 - Math.exp(-5 * visDt));
        const perspCam = state.camera as THREE.PerspectiveCamera;
        if (perspCam && 'fov' in perspCam && Math.abs(perspCam.fov - camFovRef.current) > 0.02) {
          perspCam.fov = camFovRef.current;
          perspCam.updateProjectionMatrix();
        }

        state.camera.position.copy(camPosRef.current);
        if (speedKmh > 170) {
          const shakeFrac = Math.max(0, Math.min(1, (speedKmh - 170) / 160));
          const amp = 0.026 * shakeFrac;
          const et = state.clock.elapsedTime;
          state.camera.position.x += Math.sin(et * 43.0) * amp;
          state.camera.position.y += Math.cos(et * 57.0) * amp * 0.7;
        }
        state.camera.lookAt(camLookRef.current);
      } else {
        const speedFrac = Math.max(0, Math.min(1, (speedKmh - 60) / 260));
        const targetFov = 52 + 13 * Math.pow(speedFrac, 1.2);
        camFovRef.current = THREE.MathUtils.lerp(camFovRef.current, targetFov, 1 - Math.exp(-5 * visDt));
        const perspCam = state.camera as THREE.PerspectiveCamera;
        if (perspCam && 'fov' in perspCam && Math.abs(perspCam.fov - camFovRef.current) > 0.02) {
          perspCam.fov = camFovRef.current;
          perspCam.updateProjectionMatrix();
        }

        tmpCamOffset.set(0, 1.55, 0.35).applyQuaternion(tmpCamCarQuat);
        tmpDesiredCam.copy(tmpCamCarPos).add(tmpCamOffset);
        tmpCamOffset.set(0, 1.35, 18).applyQuaternion(tmpCamCarQuat);
        tmpLookTarget.copy(tmpCamCarPos).add(tmpCamOffset);
        state.camera.position.copy(tmpDesiredCam);
        state.camera.lookAt(tmpLookTarget);
      }
    } else {
      const tOrb = rb.translation();
      liveCarMotion.x = tOrb.x;
      liveCarMotion.y = tOrb.y;
      liveCarMotion.z = tOrb.z;
      liveCarMotion.trackS = prevTrackSRef.current;
      liveCarMotion.speedMs = Math.max(0, forwardSpeed);
      liveCarMotion.active = true;
      camFovRef.current = THREE.MathUtils.lerp(camFovRef.current, 50, 1 - Math.exp(-6 * visDt));
      const perspCam = state.camera as THREE.PerspectiveCamera;
      if (perspCam && 'fov' in perspCam && Math.abs(perspCam.fov - camFovRef.current) > 0.02) {
        perspCam.fov = camFovRef.current;
        perspCam.updateProjectionMatrix();
      }
    }

    const isBrakingNow = brakeLightRef.current > 0.05;
    const lightsOrBrakeChanged =
      headlightsOnRef.current !== lastPublishedHeadlightsRef.current ||
      isBrakingNow !== lastPublishedBrakingRef.current;

    // 20 Hz Network State Emission for Multiplayer & Solo Standings/Minimap
    netEmitAccRef.current += visDt;
    if (onLocalCarSampleRef.current && (forceNetEmitRef.current || lightsOrBrakeChanged || netEmitAccRef.current >= 0.05)) {
      forceNetEmitRef.current = false;
      netEmitAccRef.current = 0;
      const t = rb.translation();
      const r = rb.rotation();
      const lv = rb.linvel();
      const visualOffsetY = visualGroupRef.current ? visualGroupRef.current.position.y - 0.02 : 0;
      onLocalCarSampleRef.current({
        x: t.x,
        y: t.y + visualOffsetY,
        z: t.z,
        qx: r.x,
        qy: r.y,
        qz: r.z,
        qw: r.w,
        vx: lv.x,
        vy: lv.y,
        vz: lv.z,
        steer: visualSteerRef.current,
        speedKmh: isHeldOnGrid ? 0 : Math.round(speedKmh),
        wheelRoll: wheelRollRef.current,
        braking: isBrakingNow,
        headlights: headlightsOnRef.current,
        attackModeActive: attackModeActiveRef.current,
        lapNumber: lapNumberRef.current,
        completedLaps: completedLapsRef.current,
        trackS: prevTrackSRef.current,
        raceProgress: unwrappedDistRef.current,
        surface: currentSurface,
        engineHealth: engineHealthRef.current,
        tireHealth: tireHealthRef.current,
        inPit: inPitBoxZone,
        bestLapMs: bestLapRef.current,
        lastLapMs: lastLapRef.current,
        finished: finishedRef.current,
        finishTimeMs: finishTimeMsRef.current,
      });
    }

    // Telemetry ~15Hz (or immediately when start lights, headlights, or brake state change)
    telemetryAccRef.current += visDt;
    const phaseChanged =
      raceStartPhaseRef.current !== lastPublishedPhaseRef.current ||
      startLightsLitRef.current !== lastPublishedLightsRef.current ||
      drsAvailableRef.current !== lastPublishedDrsAvailRef.current ||
      drsActiveRef.current !== lastPublishedDrsActiveRef.current ||
      lastIsDraftingRef.current !== lastPublishedDraftingRef.current ||
      lightsOrBrakeChanged;

    if (phaseChanged || telemetryAccRef.current >= 0.066) {
      telemetryAccRef.current = 0;
      const isIdleOrbit =
        cameraMode === 'orbit' &&
        speedKmh < 0.5 &&
        throttle === 0 &&
        brake === 0 &&
        Math.abs(steerRef.current) < 0.01 &&
        !inPitBoxZone &&
        pitStopStatus === 'none' &&
        !recoveryNoticeActive &&
        !isFlippedNow;
      if (phaseChanged || !isIdleOrbit || !wasIdleOrbitRef.current) {
        wasIdleOrbitRef.current = isIdleOrbit;
        lastPublishedPhaseRef.current = raceStartPhaseRef.current;
        lastPublishedLightsRef.current = startLightsLitRef.current;
        lastPublishedHeadlightsRef.current = headlightsOnRef.current;
        lastPublishedBrakingRef.current = isBrakingNow;
        lastPublishedDrsAvailRef.current = drsAvailableRef.current;
        lastPublishedDrsActiveRef.current = drsActiveRef.current;
        lastPublishedDraftingRef.current = lastIsDraftingRef.current;
        const payload: TelemetryData = {
          speedKmh: isHeldOnGrid ? 0 : Math.round(speedKmh),
          gear: gearRef.current,
          rpmNorm: rpmNormRef.current,
          throttle,
          brake,
          steer: steerRef.current,
          headlightsOn: headlightsOnRef.current,
          isBraking: isBrakingNow,
          surface: currentSurface,
          surfacePenaltyPct: currentTier * 5,
          engineHealth: engineHealthRef.current,
          tireHealth: tireHealthRef.current,
          inPitLane: inPitBoxZone,
          inPitBoxZone,
          pitStopProgress: Math.min(1, pitStopTimerRef.current / 3.0),
          pitStopRemainingSec: Math.max(0, 3.0 - pitStopTimerRef.current),
          pitStopStatus,
          raceStartPhase: raceStartPhaseRef.current,
          startLightsLit: startLightsLitRef.current,
          recoveryNotice: recoveryNoticeActive,
          isFlipped: isFlippedNow,
          lapNumber: lapNumberRef.current,
          lapTimeMs: isHeldOnGrid ? 0 : Math.max(0, nowMs - lapStartRef.current),
          bestLapMs: bestLapRef.current,
          lastLapMs: lastLapRef.current,
          isElectric: carClass === 'fe',
          batteryPct: batteryPctRef.current,
          attackModeRemainingSec: attackModeRemainingRef.current,
          isRegenerating: lastIsRegeneratingRef.current,
          isCharging: lastIsChargingRef.current,
          isDrafting: lastIsDraftingRef.current,
          cornerWarning: lastCornerWarningRef.current,
          drsAvailable: drsAvailableRef.current,
          drsActive: drsActiveRef.current,
        };
        publishTelemetry(payload);
        if (onTelemetry) onTelemetry(payload);
      }
    }
  });

  const initialQuat = useMemo(() => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spawnPose.yaw);
    const e = new THREE.Euler().setFromQuaternion(q);
    return [e.x, e.y, e.z] as [number, number, number];
  }, [spawnPose.yaw]);

  return (
    <>
      <RigidBody
        ref={rbRef}
        position={spawnPose.pos}
        rotation={initialQuat}
        colliders={false}
        mass={1.0}
        linearDamping={0.03}
        angularDamping={1.0}
        ccd={true}
        userData={CAR_RIGIDBODY_USER_DATA}
        onCollisionEnter={handleCollisionEnter}
      >
        {/* Full-body chassis collider (raised and frictionless so it never snags on trimesh seams) */}
        <CuboidCollider
          args={CHASSIS_COLLIDER_ARGS}
          position={CHASSIS_COLLIDER_POS}
          friction={0.0}
          restitution={0.0}
        />
        <group ref={visualGroupRef} position={VISUAL_GROUP_POS}>
          <Car3D
            position={ZERO_VEC3}
            rotation={ZERO_VEC3}
            steerAngleRef={visualSteerRef}
            wheelRotationRef={wheelRollRef}
            brakeIntensityRef={brakeLightRef}
            headlightsOn={headlightsOn}
            attackModeActiveRef={attackModeActiveRef}
            drsActiveRef={drsActiveRef}
            enableRealLights={true}
            environmentTheme={environmentTheme}
            color={presetConfig.primaryColor}
            secondaryColor={presetConfig.secondaryColor}
            carClass={carClass}
          />
        </group>
      </RigidBody>
      <mesh geometry={skidResources.geo} material={skidResources.mat} frustumCulled={false} renderOrder={2} />
      <CarParticles3D apiRef={particleApiRef} />
    </>
  );
});
