import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

interface ReferenceMapOverlayProps {
  imageUrl: string | null;
  visible: boolean;
  opacity: number;
  size: number;
  offsetX: number;
  offsetZ: number;
  rotationAngle?: number;
  groundY?: number;
  onClick?: (x: number, z: number) => void;
}

export const ReferenceMapOverlay: React.FC<ReferenceMapOverlayProps> = React.memo(({
  imageUrl,
  visible,
  opacity,
  size,
  offsetX,
  offsetZ,
  rotationAngle = 0,
  groundY = -0.35,
  onClick
}) => {
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const [texState, setTexState] = useState<{ texture: THREE.Texture; aspect: number } | null>(null);

  useEffect(() => {
    if (!visible || !imageUrl) {
      setTexState(null);
      return;
    }

    let cancelled = false;
    let loadedTex: THREE.Texture | null = null;
    const loader = new THREE.TextureLoader();

    const tex = loader.load(
      imageUrl,
      (t) => {
        if (cancelled) {
          t.dispose();
          return;
        }
        loadedTex = t;
        t.colorSpace = THREE.SRGBColorSpace;
        t.wrapS = THREE.ClampToEdgeWrapping;
        t.wrapT = THREE.ClampToEdgeWrapping;
        const img = t.image as { width?: number; height?: number } | undefined;
        const w = img?.width ?? 0;
        const h = img?.height ?? 0;
        const aspect = w > 0 && h > 0 ? w / h : 1;
        setTexState({ texture: t, aspect });
      },
      undefined,
      () => {
        if (!cancelled) {
          console.warn('Failed to load reference map:', imageUrl);
          setTexState(null);
        }
      }
    );

    return () => {
      cancelled = true;
      if (loadedTex) {
        loadedTex.dispose();
      } else {
        tex.dispose();
      }
    };
  }, [imageUrl, visible]);

  if (!visible || !texState) return null;

  const { texture, aspect } = texState;
  const planeW = aspect >= 1 ? size : size * aspect;
  const planeH = aspect >= 1 ? size / aspect : size;

  return (
    <group position={[offsetX, groundY, offsetZ]} rotation={[0, (rotationAngle * Math.PI) / 180, 0]}>
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        onPointerDown={(e) => {
          pointerDownRef.current = { x: e.clientX, y: e.clientY };
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (!pointerDownRef.current) return;
          const dist = Math.hypot(e.clientX - pointerDownRef.current.x, e.clientY - pointerDownRef.current.y);
          pointerDownRef.current = null;
          if (dist > 5) return;
          if (onClick) onClick(e.point.x, e.point.z);
        }}
      >
        <planeGeometry args={[planeW, planeH]} />
        <meshBasicMaterial
          map={texture}
          transparent
          opacity={opacity}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
});
