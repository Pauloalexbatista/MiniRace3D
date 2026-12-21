import React, { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';

const MAX_PARTICLES = 140;

export interface ParticleEmitterApi {
  spawn: (
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    sizeStart: number,
    sizeEnd: number,
    lifeSec: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
    gravity: number
  ) => void;
  clear: () => void;
}

interface CarParticles3DProps {
  apiRef: React.MutableRefObject<ParticleEmitterApi | null>;
}

function makeSoftPuffTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ny = (y / (size - 1)) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      const d2 = nx * nx + ny * ny;
      const falloff = d2 >= 1 ? 0 : Math.exp(-d2 * 3.8) * (1 - d2);
      const a = Math.max(0, Math.min(255, Math.round(falloff * 255)));
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = a;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export const CarParticles3D: React.FC<CarParticles3DProps> = React.memo(({ apiRef }) => {
  const meshRef = useRef<THREE.InstancedMesh>(null);

  const pool = useMemo(() => {
    const planeGeo = new THREE.PlaneGeometry(1, 1);
    const puffTex = makeSoftPuffTexture();
    const mat = new THREE.MeshBasicMaterial({
      map: puffTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      vertexColors: false,
      toneMapped: true,
    });

    const active = new Uint8Array(MAX_PARTICLES);
    const px = new Float32Array(MAX_PARTICLES);
    const py = new Float32Array(MAX_PARTICLES);
    const pz = new Float32Array(MAX_PARTICLES);
    const vx = new Float32Array(MAX_PARTICLES);
    const vy = new Float32Array(MAX_PARTICLES);
    const vz = new Float32Array(MAX_PARTICLES);
    const age = new Float32Array(MAX_PARTICLES);
    const life = new Float32Array(MAX_PARTICLES);
    const sizeStart = new Float32Array(MAX_PARTICLES);
    const sizeEnd = new Float32Array(MAX_PARTICLES);
    const cr = new Float32Array(MAX_PARTICLES);
    const cg = new Float32Array(MAX_PARTICLES);
    const cb = new Float32Array(MAX_PARTICLES);
    const alpha = new Float32Array(MAX_PARTICLES);
    const gravity = new Float32Array(MAX_PARTICLES);

    const scratchMat = new THREE.Matrix4();
    const scratchPos = new THREE.Vector3();
    const scratchScale = new THREE.Vector3();
    const scratchCol = new THREE.Color();
    const zeroQuat = new THREE.Quaternion();

    return {
      planeGeo,
      puffTex,
      mat,
      active,
      px, py, pz,
      vx, vy, vz,
      age, life,
      sizeStart, sizeEnd,
      cr, cg, cb,
      alpha, gravity,
      scratchMat,
      scratchPos,
      scratchScale,
      scratchCol,
      zeroQuat,
      head: 0,
      activeCount: 0,
    };
  }, []);

  useEffect(() => {
    // Initialize all instances hidden (scale 0)
    const mesh = meshRef.current;
    if (mesh) {
      pool.scratchPos.set(0, -9999, 0);
      pool.scratchScale.set(0, 0, 0);
      pool.scratchMat.compose(pool.scratchPos, pool.zeroQuat, pool.scratchScale);
      for (let i = 0; i < MAX_PARTICLES; i++) {
        mesh.setMatrixAt(i, pool.scratchMat);
        mesh.setColorAt(i, pool.scratchCol.setRGB(1, 1, 1));
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }

    apiRef.current = {
      spawn: (
        x, y, z,
        inVx, inVy, inVz,
        sStart, sEnd,
        lifeSec,
        r, g, b,
        inAlpha,
        grav
      ) => {
        const idx = pool.head;
        pool.head = (idx + 1) % MAX_PARTICLES;
        if (pool.active[idx] === 0) {
          pool.active[idx] = 1;
          pool.activeCount++;
        }
        pool.px[idx] = x;
        pool.py[idx] = y;
        pool.pz[idx] = z;
        pool.vx[idx] = inVx;
        pool.vy[idx] = inVy;
        pool.vz[idx] = inVz;
        pool.age[idx] = 0;
        pool.life[idx] = Math.max(0.08, lifeSec);
        pool.sizeStart[idx] = sStart;
        pool.sizeEnd[idx] = sEnd;
        pool.cr[idx] = r;
        pool.cg[idx] = g;
        pool.cb[idx] = b;
        pool.alpha[idx] = inAlpha;
        pool.gravity[idx] = grav;
      },
      clear: () => {
        pool.active.fill(0);
        pool.activeCount = 0;
        const m = meshRef.current;
        if (m) {
          pool.scratchPos.set(0, -9999, 0);
          pool.scratchScale.set(0, 0, 0);
          pool.scratchMat.compose(pool.scratchPos, pool.zeroQuat, pool.scratchScale);
          for (let i = 0; i < MAX_PARTICLES; i++) {
            m.setMatrixAt(i, pool.scratchMat);
          }
          m.instanceMatrix.needsUpdate = true;
        }
      },
    };

    return () => {
      apiRef.current = null;
      pool.planeGeo.dispose();
      pool.puffTex.dispose();
      pool.mat.dispose();
    };
  }, [apiRef, pool]);

  useFrame((state, delta) => {
    if (pool.activeCount === 0) return;
    const mesh = meshRef.current;
    if (!mesh) return;

    const dt = Math.min(delta, 0.05);
    const drag = Math.exp(-2.2 * dt);
    const camQ = state.camera.quaternion;

    for (let i = 0; i < MAX_PARTICLES; i++) {
      if (pool.active[i] === 0) continue;

      const nextAge = pool.age[i] + dt;
      if (nextAge >= pool.life[i]) {
        pool.active[i] = 0;
        pool.activeCount = Math.max(0, pool.activeCount - 1);
        pool.scratchPos.set(0, -9999, 0);
        pool.scratchScale.set(0, 0, 0);
        pool.scratchMat.compose(pool.scratchPos, pool.zeroQuat, pool.scratchScale);
        mesh.setMatrixAt(i, pool.scratchMat);
        continue;
      }

      pool.age[i] = nextAge;
      const t = nextAge / pool.life[i];

      pool.vx[i] *= drag;
      pool.vy[i] = pool.vy[i] * drag + pool.gravity[i] * dt;
      pool.vz[i] *= drag;

      pool.px[i] += pool.vx[i] * dt;
      pool.py[i] += pool.vy[i] * dt;
      pool.pz[i] += pool.vz[i] * dt;

      const fade = (1 - t * t) * pool.alpha[i];
      const baseSz = pool.sizeStart[i] + (pool.sizeEnd[i] - pool.sizeStart[i]) * t;
      // Scale gently shrinks at tail end so particle fades seamlessly without per-instance alpha shader overhead
      const visSz = baseSz * (t > 0.65 ? Math.max(0.01, (1 - t) / 0.35) : 1.0);

      pool.scratchPos.set(pool.px[i], pool.py[i], pool.pz[i]);
      pool.scratchScale.set(visSz, visSz, visSz);
      pool.scratchMat.compose(pool.scratchPos, camQ, pool.scratchScale);
      mesh.setMatrixAt(i, pool.scratchMat);

      pool.scratchCol.setRGB(pool.cr[i] * fade, pool.cg[i] * fade, pool.cb[i] * fade);
      mesh.setColorAt(i, pool.scratchCol);
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  });

  return (
    <instancedMesh
      ref={meshRef}
      args={[pool.planeGeo, pool.mat, MAX_PARTICLES]}
      frustumCulled={false}
      renderOrder={4}
    />
  );
});
