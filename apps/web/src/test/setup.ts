// SPDX-License-Identifier: GPL-3.0-or-later
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
    }
    observe(target: Element) {
      try {
        this.cb(
          [
            {
              target,
              contentRect: {
                x: 0,
                y: 0,
                width: 960,
                height: 540,
                top: 0,
                left: 0,
                right: 960,
                bottom: 540,
                toJSON: () => ({})
              } as DOMRectReadOnly,
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: []
            }
          ],
          this as unknown as ResizeObserver
        )
      } catch {
        // ignore observer callback errors during unmount
      }
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
}

if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
  class DOMMatrixReadOnlyStub {
    m11 = 1
    m22 = 1
    m41 = 0
    m42 = 0
    constructor(init?: string | number[]) {
      if (Array.isArray(init) && init.length >= 6) {
        this.m11 = init[0] ?? 1
        this.m22 = init[3] ?? 1
        this.m41 = init[4] ?? 0
        this.m42 = init[5] ?? 0
      }
    }
  }
  globalThis.DOMMatrixReadOnly = DOMMatrixReadOnlyStub as unknown as typeof DOMMatrixReadOnly
}

if (typeof document !== 'undefined' && typeof document.elementFromPoint !== 'function') {
  document.elementFromPoint = () => null
}

if (typeof Range !== 'undefined') {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {}
    }) as unknown as DOMRectList
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
  }
}

afterEach(() => {
  cleanup()
})
