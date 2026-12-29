/**
 * Animated Background Component
 *
 * Renders canvas-based animated backgrounds for special patterns.
 * Loads only the active animation module to avoid eagerly bundling every hook.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  ANIMATED_PATTERNS,
  isAnimatedBackgroundPattern,
  type GlobalAnimatedPatternId,
} from '../themes/patterns';
import {
  type AnimationHook,
  type AnimationModuleMap,
} from './AnimatedBackground/animationLoader';
import { useLoadedAnimationHook } from './AnimatedBackground/useLoadedAnimationHook';

export { ANIMATED_PATTERNS, isAnimatedBackgroundPattern };
export { isAnimatedBackgroundPattern as isAnimatedPattern };
export type AnimatedPatternId = GlobalAnimatedPatternId;

interface AnimatedBackgroundProps {
  pattern: string;
  darkMode: boolean;
  opacity?: number; // 0-100, default 50
}

interface AnimationRunnerProps {
  useAnimation: AnimationHook;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  darkMode: boolean;
  opacity: number;
  active: boolean;
}

/* v8 ignore start */
const animationModules: AnimationModuleMap =
  import.meta.glob('./animations/*.ts');
/* v8 ignore stop */

function useIsPageVisible(): boolean {
  const [isVisible, setIsVisible] = useState(
    () => document.visibilityState === 'visible'
  );

  useEffect(() => {
    const handleVisibilityChange = () => {
      setIsVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  return isVisible;
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!mediaQuery) return;

    const handleChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, []);

  return prefersReducedMotion;
}

const AnimationRunner: React.FC<AnimationRunnerProps> = ({
  useAnimation,
  canvasRef,
  darkMode,
  opacity,
  active,
}) => {
  useAnimation(canvasRef, darkMode, opacity, active);
  return null;
};

export const AnimatedBackground: React.FC<AnimatedBackgroundProps> = ({
  pattern,
  darkMode,
  opacity = 50,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animationCanvasRef = canvasRef as React.RefObject<HTMLCanvasElement>;
  const animatedPattern = isAnimatedBackgroundPattern(pattern) ? pattern : null;
  const activeHook = useLoadedAnimationHook(animatedPattern, animationModules);
  const isVisible = useIsPageVisible();
  const prefersReducedMotion = usePrefersReducedMotion();

  if (!animatedPattern) {
    return null;
  }

  const active = isVisible && !prefersReducedMotion;

  return (
    <>
      <canvas
        ref={canvasRef}
        className="fixed inset-0 pointer-events-none"
        style={{
          zIndex: -1,
          opacity: opacity / 100,
        }}
        aria-hidden="true"
      />
      {activeHook && opacity > 0 && (
        <AnimationRunner
          key={animatedPattern}
          useAnimation={activeHook}
          canvasRef={animationCanvasRef}
          darkMode={darkMode}
          opacity={opacity}
          active={active}
        />
      )}
    </>
  );
};

export default AnimatedBackground;
