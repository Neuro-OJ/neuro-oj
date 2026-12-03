import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { useSharedNow } from '~/composables/useSharedNow';

describe('useSharedNow 共享时钟与可见性暂停', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    vi.useRealTimers();
  });

  it('同间隔多个订阅方共用同一个 setInterval，全部销毁后清理定时器', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const s1 = effectScope();
    const s2 = effectScope();
    const n1 = s1.run(() => useSharedNow(1000))!;
    const n2 = s2.run(() => useSharedNow(1000))!;

    expect(n1).toBe(n2);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    const before = n1.value;
    vi.advanceTimersByTime(1000);
    expect(n1.value).toBeGreaterThan(before);

    s1.stop();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);

    s2.stop();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it('标签页隐藏时暂停定时器，恢复可见时重新同步并继续', () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const scope = effectScope();
    const now = scope.run(() => useSharedNow(500))!;

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    const frozen = now.value;
    vi.advanceTimersByTime(2000);
    expect(now.value).toBe(frozen);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(now.value).toBeGreaterThan(frozen);
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);

    scope.stop();
    clearIntervalSpy.mockRestore();
    setIntervalSpy.mockRestore();
  });
});
