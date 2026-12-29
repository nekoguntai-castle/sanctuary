import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnimatedPriceValue } from '../../../src/components/Dashboard/PriceChart/useAnimatedPriceValue';

describe('useAnimatedPriceValue', () => {
  let now = 1000;
  let nextFrameId = 1;
  let rafCallbacks: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    now = 1000;
    nextFrameId = 1;
    rafCallbacks = new Map();

    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      rafCallbacks.set(id, cb);
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      rafCallbacks.delete(id);
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flushRaf = (timestamp: number) => {
    now = timestamp;
    const callbacks = Array.from(rafCallbacks.values());
    rafCallbacks.clear();
    act(() => {
      callbacks.forEach((cb) => cb(timestamp));
    });
  };

  it('animates from initial value to new value and settles when complete', () => {
    const { result, rerender } = renderHook(
      ({ value }) => useAnimatedPriceValue(value),
      { initialProps: { value: 100 as number | null } },
    );

    expect(result.current.displayValue).toBe(100);
    expect(result.current.isAnimating).toBe(false);

    rerender({ value: 120 });
    expect(result.current.isAnimating).toBe(true);

    // Mid-animation at 400ms (progress = 0.5, easeOutCubic(0.5) = 0.875 => 117.5)
    flushRaf(1400);
    expect(result.current.displayValue).toBeCloseTo(117.5, 5);
    expect(result.current.isAnimating).toBe(true);

    // Complete at 1800ms
    flushRaf(1800);
    expect(result.current.displayValue).toBe(120);
    expect(result.current.isAnimating).toBe(false);
  });

  it('animates smoothly back and settles when reverting 100 -> 120 -> 100 mid-animation', () => {
    const { result, rerender } = renderHook(
      ({ value }) => useAnimatedPriceValue(value),
      { initialProps: { value: 100 as number | null } },
    );

    rerender({ value: 120 });
    expect(result.current.isAnimating).toBe(true);

    // Advance one frame mid-animation (displayValue moves to 117.5)
    flushRaf(1400);
    expect(result.current.displayValue).toBeCloseTo(117.5, 5);

    // Revert back to 100 while animation is still running
    rerender({ value: 100 });
    expect(result.current.isAnimating).toBe(true);

    // Complete the revert animation from 117.5 -> 100
    flushRaf(2200);
    expect(result.current.displayValue).toBe(100);
    expect(result.current.isAnimating).toBe(false);
  });

  it('clears isAnimating and restores value when reverting 100 -> 120 -> 100 before first frame runs', () => {
    const { result, rerender } = renderHook(
      ({ value }) => useAnimatedPriceValue(value),
      { initialProps: { value: 100 as number | null } },
    );

    rerender({ value: 120 });
    expect(result.current.isAnimating).toBe(true);

    // Revert immediately before any RAF frame fires (displayValueRef is still 100)
    rerender({ value: 100 });
    expect(result.current.displayValue).toBe(100);
    expect(result.current.isAnimating).toBe(false);
  });

  it('handles null -> number -> null transitions', () => {
    const { result, rerender } = renderHook(
      ({ value }) => useAnimatedPriceValue(value),
      { initialProps: { value: null as number | null } },
    );

    expect(result.current.displayValue).toBeNull();
    expect(result.current.isAnimating).toBe(false);

    rerender({ value: 50 });
    expect(result.current.displayValue).toBe(50);
    expect(result.current.isAnimating).toBe(false);

    rerender({ value: null });
    expect(result.current.displayValue).toBeNull();
    expect(result.current.isAnimating).toBe(false);
  });
});
