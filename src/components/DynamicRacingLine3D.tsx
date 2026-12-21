import React, { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { SplineNode, buildSplineArcSampler } from '../tracks';
import { SpeedPreset } from '../physics';
import { CarClass } from './Car3D';
import { computeAiTrackProfile } from './AIRacerManager';
import { liveCarMotion } from '../telemetryStore';

interface DynamicRacingLine3DProps {
  spline: SplineNode[];
  isClosed: boolean;
  visible: boolean;
  carClass: CarClass;
  speedPreset: SpeedPreset;
}

const CLASS_CORNER_FACTOR: Record<CarClass, number> = {
  f1: 1.24,
  fe: 1.12,
  gt: 1.00,
  rally: 0.90,
  drift: 0.85,
};

const PRESET_CORNER_FACTOR: Record<SpeedPreset, number> = {
  calm: 0.82,
  sport: 0.95,
  extreme: 1.05,
};

const CLASS_BRAKE_DECEL: Record<CarClass, number> = {
  f1: 38,
  fe: 34,
  gt: 28,
  rally: 24,
  drift: 22,
};

const VERTEX_SHADER = `
  attribute float aArcS;
  attribute float aSafeSpeed;
  varying vec2 vUv;
  varying float vArcS;
  varying float vSafeSpeed;
  void main() {
    vUv = uv;
    vArcS = aArcS;
    vSafeSpeed = aSafeSpeed;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  uniform float uCarS;
  uniform float uCarSpeed;
  uniform float uTrackLen;
  uniform float uIsClosed;
  uniform float uTime;
  varying vec2 vUv;
  varying float vArcS;
  varying float vSafeSpeed;

  void main() {
    float dAhead = vArcS - uCarS;
    if (uIsClosed > 0.5 && uTrackLen > 1.0) {
      dAhead = mod(dAhead + uTrackLen * 0.5, uTrackLen) - uTrackLen * 0.5;
    }
    if (dAhead < -10.0 || dAhead > 210.0) discard;

    float distFade = smoothstep(-10.0, 4.0, dAhead) * (1.0 - smoothstep(130.0, 210.0, dAhead));
    float ratio = uCarSpeed / max(8.0, vSafeSpeed);

    vec3 cGreen = vec3(0.06, 0.82, 0.50);
    vec3 cYellow = vec3(0.98, 0.80, 0.08);
    vec3 cRed = vec3(0.96, 0.22, 0.22);

    vec3 col;
    if (ratio < 0.94) {
      col = mix(cGreen, cYellow, smoothstep(0.80, 0.94, ratio));
    } else {
      col = mix(cYellow, cRed, smoothstep(0.94, 1.06, ratio));
    }
    if (ratio >= 1.05) {
      col *= 0.85 + 0.15 * sin(uTime * 12.0);
    }

    float cx = abs(vUv.x - 0.5) * 2.0;
    float phase = fract(vUv.y - uTime * 0.45);
    float chevPos = fract(phase + cx * 0.42);
    float chevMask = smoothstep(0.08, 0.18, chevPos) * (1.0 - smoothstep(0.56, 0.68, chevPos));
    float edgeMask = 1.0 - smoothstep(0.72, 1.0, cx);
    float centerGuide = (1.0 - smoothstep(0.08, 0.22, cx)) * 0.35;
    float alpha = max(chevMask * edgeMask * 0.82, centerGuide) * distFade;
    if (alpha <= 0.01) discard;

    gl_FragColor = vec4(col, alpha);
  }
`;

export const DynamicRacingLine3D: React.FC<DynamicRacingLine3DProps> = React.memo(({
  spline,
  isClosed,
  visible,
  carClass,
  speedPreset,
}) => {
  const resources = useMemo(() => {
    if (!visible || !spline || spline.length < 4) return null;

    const arcSampler = buildSplineArcSampler(spline, isClosed);
    const L = arcSampler.totalLen;
    if (L < 35) return null;

    const profile = computeAiTrackProfile(arcSampler, isClosed);
    const nProf = profile.maxCornerSpeeds.length;
    if (nProf < 2) return null;

    const count = Math.min(900, Math.max(24, Math.floor(L / 3.5)));
    const stepLen = L / (isClosed ? count : count - 1);
    const cornerScale = CLASS_CORNER_FACTOR[carClass] * PRESET_CORNER_FACTOR[speedPreset];
    const brakeDecel = CLASS_BRAKE_DECEL[carClass];

    const safeSpeeds = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const s = isClosed ? i * stepLen : Math.min(L, i * stepLen);
      const pIdx = Math.min(nProf - 1, Math.floor((s / profile.step)) % nProf);
      safeSpeeds[i] = Math.min(130, Math.max(10, profile.maxCornerSpeeds[pIdx] * cornerScale));
    }

    // 2 backward braking passes so yellow/red zones start accurately before each corner
    for (let pass = 0; pass < 2; pass++) {
      for (let i = count - 1; i >= 0; i--) {
        if (!isClosed && i === count - 1) continue;
        const iNext = (i + 1) % count;
        const vNext = safeSpeeds[iNext];
        const vLim = Math.sqrt(vNext * vNext + 2 * brakeDecel * stepLen);
        if (vLim < safeSpeeds[i]) safeSpeeds[i] = vLim;
      }
    }

    const vertCount = isClosed ? count + 1 : count;
    const positions = new Float32Array(vertCount * 2 * 3);
    const uvs = new Float32Array(vertCount * 2 * 2);
    const arcSs = new Float32Array(vertCount * 2);
    const safeArr = new Float32Array(vertCount * 2);
    const indices = new Uint32Array((isClosed ? count : count - 1) * 6);

    const halfRibbonW = 0.75;
    for (let i = 0; i < vertCount; i++) {
      const srcIdx = i % count;
      const s = isClosed ? i * stepLen : Math.min(L, i * stepLen);
      const sp = arcSampler.sampleAt(s);
      const pIdx = Math.min(nProf - 1, Math.floor(((s % L) + L) % L / profile.step));
      const laneFrac = profile.idealLaneFrac[pIdx] || 0;
      const halfRoadW = (sp.width || 18) * 0.5;
      const latOffset = laneFrac * Math.max(1.2, halfRoadW - 2.2);

      const cx = sp.x + sp.lx * latOffset;
      const cz = sp.z + sp.lz * latOffset;
      const cy = sp.y + Math.abs(sp.bankSin) * halfRoadW - latOffset * sp.bankSin + 0.065;
      const safeV = safeSpeeds[srcIdx];
      const vCoord = s / 5.0;

      const vBase = i * 2;
      const pBase = vBase * 3;
      const uBase = vBase * 2;

      positions[pBase] = cx - sp.lx * halfRibbonW;
      positions[pBase + 1] = cy + halfRibbonW * sp.bankSin;
      positions[pBase + 2] = cz - sp.lz * halfRibbonW;

      positions[pBase + 3] = cx + sp.lx * halfRibbonW;
      positions[pBase + 4] = cy - halfRibbonW * sp.bankSin;
      positions[pBase + 5] = cz + sp.lz * halfRibbonW;

      uvs[uBase] = 0;
      uvs[uBase + 1] = vCoord;
      uvs[uBase + 2] = 1;
      uvs[uBase + 3] = vCoord;

      arcSs[vBase] = isClosed ? (srcIdx * stepLen) : s;
      arcSs[vBase + 1] = arcSs[vBase];

      safeArr[vBase] = safeV;
      safeArr[vBase + 1] = safeV;
    }

    const segCount = isClosed ? count : count - 1;
    for (let i = 0; i < segCount; i++) {
      const a = i * 2;
      const b = (i + 1) * 2;
      const k = i * 6;
      indices[k] = a;
      indices[k + 1] = b;
      indices[k + 2] = a + 1;
      indices[k + 3] = a + 1;
      indices[k + 4] = b;
      indices[k + 5] = b + 1;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute('aArcS', new THREE.BufferAttribute(arcSs, 1));
    geo.setAttribute('aSafeSpeed', new THREE.BufferAttribute(safeArr, 1));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeBoundingSphere();

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uCarS: { value: 0 },
        uCarSpeed: { value: 0 },
        uTrackLen: { value: L },
        uIsClosed: { value: isClosed ? 1.0 : 0.0 },
        uTime: { value: 0 },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    return { geo, mat };
  }, [spline, isClosed, visible, carClass, speedPreset]);

  useEffect(() => {
    return () => {
      resources?.geo.dispose();
      resources?.mat.dispose();
    };
  }, [resources]);

  useFrame((state) => {
    if (!resources) return;
    resources.mat.uniforms.uCarS.value = liveCarMotion.trackS;
    resources.mat.uniforms.uCarSpeed.value = liveCarMotion.speedMs;
    resources.mat.uniforms.uTime.value = state.clock.elapsedTime;
  });

  if (!resources) return null;
  return (
    <mesh
      geometry={resources.geo}
      material={resources.mat}
      frustumCulled={false}
      renderOrder={3}
    />
  );
});
