import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { Stars, Grid } from '@react-three/drei';
import { liveCarMotion } from '../telemetryStore';

interface Environment3DProps {
  theme?: 'day' | 'sunset' | 'night';
  groundY?: number;
  showEditorGrid?: boolean;
  followTarget?: boolean;
}

const ENV_CONFIG_MAP = {
  day: {
    bg: '#93c5fd',
    ground: '#3d9960',
    sunColor: '#fffbeb',
    sunPos: [200, 350, 150] as [number, number, number],
    sunIntensity: 2.05,
    ambientColor: '#f8fafc',
    ambientIntensity: 0.78,
    gridColor: '#2f855a',
    skyTop: '#2563eb',
    skyMid: '#7dd3fc',
    skyHorizon: '#e0f2fe',
    cloudColor: '#ffffff',
    cloudOpacity: 0.36,
    mountainColor: '#527996',
  },
  sunset: {
    bg: '#fdba74',
    ground: '#437356',
    sunColor: '#fb923c',
    sunPos: [250, 120, -180] as [number, number, number],
    sunIntensity: 2.15,
    ambientColor: '#ffedd5',
    ambientIntensity: 0.85,
    gridColor: '#365d45',
    skyTop: '#312e81',
    skyMid: '#ea580c',
    skyHorizon: '#fde68a',
    cloudColor: '#fed7aa',
    cloudOpacity: 0.38,
    mountainColor: '#4c3b57',
  },
  night: {
    bg: '#0a0f1d',
    ground: '#121a29',
    sunColor: '#93c5fd',
    sunPos: [80, 280, 80] as [number, number, number],
    sunIntensity: 1.45,
    ambientColor: '#475569',
    ambientIntensity: 1.05,
    gridColor: '#1e293b',
    skyTop: '#020617',
    skyMid: '#0b1428',
    skyHorizon: '#1e293b',
    cloudColor: '#334155',
    cloudOpacity: 0.16,
    mountainColor: '#0f172a',
  },
} as const;

function makeGroundTurfTexture(): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  let seed = 9001;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      const patch =
        Math.sin(u * 2 + v * 1) * 8 +
        Math.cos(u * 1 - v * 3) * 6 +
        Math.sin(u * 5 + v * 4) * 4;
      const blade = (nextRand() - 0.5) * 20;
      const base = 228 + patch + blade;
      const r = Math.max(180, Math.min(255, Math.round(base * 0.96)));
      const g = Math.max(190, Math.min(255, Math.round(base * 1.02)));
      const b = Math.max(175, Math.min(255, Math.round(base * 0.90)));
      const idx = (y * size + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(140, 140);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

const SKY_VERTEX_SHADER = `
  varying vec3 vWorldDir;
  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(position);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const SKY_FRAGMENT_SHADER = `
  uniform vec3 uTopColor;
  uniform vec3 uMidColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uCloudColor;
  uniform float uCloudOpacity;
  uniform vec3 uMountainColor;
  uniform float uTime;
  varying vec3 vWorldDir;

  void main() {
    vec3 dir = normalize(vWorldDir);
    float h = clamp(dir.y, 0.0, 1.0);

    vec3 col = mix(uHorizonColor, uMidColor, smoothstep(0.0, 0.24, h));
    col = mix(col, uTopColor, smoothstep(0.20, 0.82, h));

    // Sun disc + soft Mie atmospheric halo
    float sunCos = max(0.0, dot(dir, normalize(uSunDir)));
    col += uSunColor * pow(sunCos, 96.0) * 0.55;
    col += uSunColor * pow(sunCos, 10.0) * 0.16;

    // Soft drifting sky clouds
    if (dir.y > 0.03) {
      vec2 cuv = dir.xz / (dir.y + 0.18) * 1.45;
      float t = uTime * 0.008;
      float n1 = sin(cuv.x * 1.3 + t) * cos(cuv.y * 1.1 - t * 0.6);
      float n2 = sin(cuv.x * 2.7 - cuv.y * 1.9 + t * 1.2) * 0.5;
      float n3 = cos(cuv.x * 4.3 + cuv.y * 3.1 - t * 0.8) * 0.25;
      float cloud = smoothstep(0.32, 0.95, n1 + n2 + n3);
      float cloudFade = smoothstep(0.03, 0.18, dir.y) * (1.0 - smoothstep(0.62, 0.92, dir.y));
      col = mix(col, uCloudColor, cloud * cloudFade * uCloudOpacity);
    }

    // Subtle distant horizon mountain silhouette ring
    float az = atan(dir.z, dir.x);
    float ridge =
      0.024 +
      0.014 * sin(az * 5.0 + 0.7) +
      0.009 * cos(az * 11.0 - 1.3) +
      0.005 * sin(az * 23.0 + 2.1);
    if (dir.y < ridge && dir.y > -0.04) {
      float mMix = smoothstep(-0.02, 0.012, ridge - dir.y);
      col = mix(col, mix(uHorizonColor, uMountainColor, 0.62), mMix * 0.78);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

export const Environment3D: React.FC<Environment3DProps> = React.memo(({
  theme = 'day',
  groundY = -1,
  showEditorGrid = false,
  followTarget = true,
}) => {
  const configs = ENV_CONFIG_MAP[theme] || ENV_CONFIG_MAP.day;
  const { gl, scene } = useThree();
  const sunLightRef = useRef<THREE.DirectionalLight>(null);
  const sunTarget = useMemo(() => new THREE.Object3D(), []);
  const sunDir = useMemo(
    () => new THREE.Vector3(...configs.sunPos).normalize(),
    [configs.sunPos]
  );

  const groundTurfTex = useMemo(() => makeGroundTurfTexture(), []);
  const skyResources = useMemo(() => {
    const geo = new THREE.SphereGeometry(4200, 32, 16);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTopColor: { value: new THREE.Color(configs.skyTop) },
        uMidColor: { value: new THREE.Color(configs.skyMid) },
        uHorizonColor: { value: new THREE.Color(configs.skyHorizon) },
        uSunDir: { value: new THREE.Vector3(...configs.sunPos).normalize() },
        uSunColor: { value: new THREE.Color(configs.sunColor) },
        uCloudColor: { value: new THREE.Color(configs.cloudColor) },
        uCloudOpacity: { value: configs.cloudOpacity },
        uMountainColor: { value: new THREE.Color(configs.mountainColor) },
        uTime: { value: 0 },
      },
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    return { geo, mat };
  }, []);

  useEffect(() => {
    skyResources.mat.uniforms.uTopColor.value.set(configs.skyTop);
    skyResources.mat.uniforms.uMidColor.value.set(configs.skyMid);
    skyResources.mat.uniforms.uHorizonColor.value.set(configs.skyHorizon);
    skyResources.mat.uniforms.uSunDir.value.copy(sunDir);
    skyResources.mat.uniforms.uSunColor.value.set(configs.sunColor);
    skyResources.mat.uniforms.uCloudColor.value.set(configs.cloudColor);
    skyResources.mat.uniforms.uCloudOpacity.value = configs.cloudOpacity;
    skyResources.mat.uniforms.uMountainColor.value.set(configs.mountainColor);
  }, [skyResources, configs, sunDir]);

  useEffect(() => {
    return () => {
      groundTurfTex.dispose();
      skyResources.geo.dispose();
      skyResources.mat.dispose();
    };
  }, [groundTurfTex, skyResources]);

  useLayoutEffect(() => {
    const light = sunLightRef.current;
    if (!light) return;
    light.target = sunTarget;
    if (!followTarget) {
      sunTarget.position.set(0, groundY, 0);
      light.position.set(...configs.sunPos);
      sunTarget.updateMatrixWorld();
    }
    const cam = light.shadow.camera as THREE.OrthographicCamera;
    const halfSpan = followTarget ? 85 : 450;
    cam.left = -halfSpan;
    cam.right = halfSpan;
    cam.top = halfSpan;
    cam.bottom = -halfSpan;
    cam.near = followTarget ? 20 : 10;
    cam.far = followTarget ? 750 : 2500;
    cam.updateProjectionMatrix();
  }, [followTarget, groundY, configs.sunPos, sunTarget]);

  useFrame((state) => {
    skyResources.mat.uniforms.uTime.value = state.clock.elapsedTime;
    if (!followTarget || !sunLightRef.current) return;

    const rawX = liveCarMotion.active ? liveCarMotion.x : state.camera.position.x;
    const rawY = liveCarMotion.active ? liveCarMotion.y : groundY;
    const rawZ = liveCarMotion.active ? liveCarMotion.z : state.camera.position.z;
    // Snap to 2m world grid so shadow texels never shimmer as the car moves
    const fx = Math.round(rawX / 2) * 2;
    const fz = Math.round(rawZ / 2) * 2;

    sunTarget.position.set(fx, rawY, fz);
    sunLightRef.current.position.set(
      fx + sunDir.x * 260,
      rawY + sunDir.y * 260,
      fz + sunDir.z * 260
    );
    sunTarget.updateMatrixWorld();
  });

  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl);
    pmrem.compileEquirectangularShader();

    const envScene = new THREE.Scene();
    const disposables: Array<{ dispose: () => void }> = [];

    const skyColor = theme === 'night' ? '#0b1426' : theme === 'sunset' ? '#fdba74' : '#7dd3fc';
    const horizonColor = theme === 'night' ? '#1e293b' : theme === 'sunset' ? '#fb923c' : '#e0f2fe';
    const groundColor = theme === 'night' ? '#0f172a' : theme === 'sunset' ? '#3f4f44' : '#334155';

    const domeGeo = new THREE.SphereGeometry(20, 16, 12);
    const domeMat = new THREE.MeshBasicMaterial({ color: skyColor, side: THREE.BackSide });
    envScene.add(new THREE.Mesh(domeGeo, domeMat));
    disposables.push(domeGeo, domeMat);

    const bandGeo = new THREE.CylinderGeometry(18, 18, 5, 24, 1, true);
    const bandMat = new THREE.MeshBasicMaterial({ color: horizonColor, side: THREE.BackSide });
    const bandMesh = new THREE.Mesh(bandGeo, bandMat);
    bandMesh.position.y = 0.5;
    envScene.add(bandMesh);
    disposables.push(bandGeo, bandMat);

    const floorGeo = new THREE.CircleGeometry(19, 16);
    const floorMat = new THREE.MeshBasicMaterial({ color: groundColor, side: THREE.DoubleSide });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.y = -2.5;
    envScene.add(floorMesh);
    disposables.push(floorGeo, floorMat);

    if (theme === 'night') {
      const stripGeo = new THREE.PlaneGeometry(14, 2.2);
      const stripMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(3.5, 3.8, 4.4), side: THREE.DoubleSide });
      disposables.push(stripGeo, stripMat);
      for (const [lx, ly, lz, ry] of [
        [-8, 10, -8, Math.PI / 4],
        [8, 10, -8, -Math.PI / 4],
        [-8, 10, 8, -Math.PI / 4],
        [8, 10, 8, Math.PI / 4],
      ]) {
        const m = new THREE.Mesh(stripGeo, stripMat);
        m.position.set(lx, ly, lz);
        m.rotation.set(Math.PI / 3, ry, 0);
        envScene.add(m);
      }
    } else {
      const sunGeo = new THREE.CircleGeometry(theme === 'sunset' ? 4.2 : 3.0, 16);
      const sunMat = new THREE.MeshBasicMaterial({
        color: theme === 'sunset' ? new THREE.Color(5.0, 3.2, 1.5) : new THREE.Color(4.5, 4.4, 4.0),
        side: THREE.DoubleSide,
      });
      const sunMesh = new THREE.Mesh(sunGeo, sunMat);
      sunMesh.position.set(...configs.sunPos).normalize().multiplyScalar(14);
      sunMesh.lookAt(0, 0, 0);
      envScene.add(sunMesh);
      disposables.push(sunGeo, sunMat);
    }

    const envRT = pmrem.fromScene(envScene, 0.04);
    scene.environment = envRT.texture;
    const typedScene = scene as THREE.Scene & { environmentIntensity?: number };
    typedScene.environmentIntensity = theme === 'night' ? 0.72 : theme === 'sunset' ? 0.82 : 0.85;

    for (const d of disposables) d.dispose();
    pmrem.dispose();

    return () => {
      if (scene.environment === envRT.texture) {
        scene.environment = null;
      }
      envRT.dispose();
    };
  }, [gl, scene, theme, configs.sunPos]);

  return (
    <>
      <color attach="background" args={[configs.bg]} />
      <fog attach="fog" args={[configs.bg, 2200, 6200]} />

      {/* Atmospheric Procedural Sky Dome (Gradient + Sun + Clouds + Horizon Silhouette) */}
      <mesh geometry={skyResources.geo} material={skyResources.mat} frustumCulled={false} renderOrder={-10} />

      {/* Main Sun / Key Light with texel-snapped follow shadow frustum */}
      <primitive object={sunTarget} dispose={null} />
      <directionalLight
        ref={sunLightRef}
        position={configs.sunPos}
        intensity={configs.sunIntensity}
        color={configs.sunColor}
        castShadow
        shadow-mapSize-width={2048}
        shadow-mapSize-height={2048}
        shadow-camera-far={followTarget ? 750 : 2500}
        shadow-camera-near={followTarget ? 20 : 10}
        shadow-camera-left={followTarget ? -85 : -450}
        shadow-camera-right={followTarget ? 85 : 450}
        shadow-camera-top={followTarget ? 85 : 450}
        shadow-camera-bottom={followTarget ? -85 : -450}
        shadow-bias={-0.0004}
        shadow-normalBias={0.04}
      />

      {/* Ambient & Sky Fill Light */}
      <ambientLight intensity={configs.ambientIntensity} color={configs.ambientColor} />
      <hemisphereLight
        args={[configs.bg, configs.ground, theme === 'night' ? 0.82 : 0.48]}
      />

      {/* Night Sky Stars */}
      {theme === 'night' && <Stars radius={1200} depth={120} count={3500} factor={6} saturation={0.2} fade speed={0.8} />}

      {/* Natural Textured Turf Ground Plane */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, groundY - 0.2, 0]} receiveShadow>
        <planeGeometry args={[5000, 5000]} />
        <meshStandardMaterial
          color={configs.ground}
          map={groundTurfTex}
          roughness={0.94}
          metalness={0}
        />
      </mesh>

      {/* Architectural Editor Grid (Editor mode only — hidden in race/play mode) */}
      {showEditorGrid && (
        <Grid
          position={[0, groundY - 0.15, 0]}
          args={[4000, 4000]}
          cellSize={25}
          cellThickness={0.7}
          cellColor={configs.gridColor}
          sectionSize={125}
          sectionThickness={1.4}
          sectionColor={configs.gridColor}
          fadeDistance={1800}
          fadeStrength={1.2}
        />
      )}
    </>
  );
});
