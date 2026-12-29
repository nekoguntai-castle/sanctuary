import { useEffect, useRef, useState } from 'react';
import { getPriceDirection } from './animatedPriceModel';
import type { PriceDirection } from './types';

interface AnimatedPriceState {
  displayValue: number | null;
  direction: PriceDirection;
  isAnimating: boolean;
}

const ANIMATION_DURATION_MS = 800;

function easeOutCubic(progress: number) {
  return 1 - Math.pow(1 - progress, 3);
}

export function useAnimatedPriceValue(value: number | null): AnimatedPriceState {
  const [displayValue, setDisplayValue] = useState<number | null>(value);
  const [isAnimating, setIsAnimating] = useState(false);
  const previousValueRef = useRef<number | null>(value);
  const displayValueRef = useRef<number | null>(value);
  const animationRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (value === null) {
      displayValueRef.current = null;
      setDisplayValue(null);
      setIsAnimating(false);
      previousValueRef.current = null;
      animationRef.current = undefined;
      return;
    }

    if (previousValueRef.current === null) {
      displayValueRef.current = value;
      setDisplayValue(value);
      previousValueRef.current = value;
      return;
    }

    if (previousValueRef.current === value) {
      displayValueRef.current = value;
      setDisplayValue(value);
      setIsAnimating(false);
      return;
    }

    setIsAnimating(true);
    const startValue = previousValueRef.current;
    const endValue = value;
    const startTime = performance.now();

    const animate = (currentTime: number) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / ANIMATION_DURATION_MS, 1);
      const currentValue = startValue + (endValue - startValue) * easeOutCubic(progress);

      displayValueRef.current = currentValue;
      setDisplayValue(currentValue);

      if (progress < 1) {
        animationRef.current = requestAnimationFrame(animate);
        return;
      }

      animationRef.current = undefined;
      setIsAnimating(false);
      previousValueRef.current = value;
    };

    animationRef.current = requestAnimationFrame(animate);

    return () => {
      if (animationRef.current !== undefined) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = undefined;
        previousValueRef.current = displayValueRef.current;
      }
    };
  }, [value]);

  return {
    displayValue: value === null ? null : displayValue,
    direction: getPriceDirection(value, previousValueRef.current),
    isAnimating,
  };
}
