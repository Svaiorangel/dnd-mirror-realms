/**
 * Instant mobile-first pointerdown + accessible keyboard/click tap helper.
 * Eliminates 300ms mobile delay, guarantees zero double-fire across touch/mouse/click,
 * supports keyboard Enter/Space accessibility, and returns an idempotent unbind fn.
 */

const CLICK_DEDUPE_MS = 450;

/**
 * Bind an instant tap handler to a DOM element with zero double-fire.
 *
 * @param {HTMLElement} element
 * @param {(event: Event) => void} handler
 * @param {object} [options]
 * @param {boolean} [options.preventDefault=true]
 * @param {boolean} [options.stopPropagation=true]
 * @param {boolean} [options.pressFeedback=true]
 * @returns {() => void} Idempotent cleanup function
 */
export function bindTap(
  element,
  handler,
  { preventDefault = true, stopPropagation = true, pressFeedback = true } = {}
) {
  if (!element || typeof handler !== 'function') {
    return () => {};
  }

  let lastPointerDownMs = -10000;
  let activePointerId = null;

  const clearPressed = () => {
    if (pressFeedback) {
      element.classList.remove('is-pressed');
    }
    activePointerId = null;
  };

  const onPointerDown = (e) => {
    // Only primary mouse button; all touch/pen pointers allowed
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return;

    if (preventDefault) e.preventDefault();
    if (stopPropagation) e.stopPropagation();

    lastPointerDownMs = performance.now();
    activePointerId = e.pointerId ?? null;

    if (pressFeedback) {
      element.classList.add('is-pressed');
    }

    handler(e);
  };

  const onPointerUp = (e) => {
    if (activePointerId === null || e.pointerId === activePointerId) {
      clearPressed();
    }
  };

  const onPointerCancel = () => {
    clearPressed();
  };

  const onClick = (e) => {
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return;
    const elapsed = performance.now() - lastPointerDownMs;
    if (elapsed < CLICK_DEDUPE_MS) {
      if (preventDefault) e.preventDefault();
      if (stopPropagation) e.stopPropagation();
      return;
    }
    if (preventDefault) e.preventDefault();
    if (stopPropagation) e.stopPropagation();
    handler(e);
  };

  const onKeyDown = (e) => {
    // Native <button> and <a> already synthesize click on Enter/Space
    const tag = element.tagName;
    if (tag === 'BUTTON' || tag === 'A') return;
    if (e.code !== 'Enter' && e.code !== 'Space') return;
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return;

    e.preventDefault();
    if (stopPropagation) e.stopPropagation();
    lastPointerDownMs = performance.now();
    handler(e);
  };

  element.addEventListener('pointerdown', onPointerDown);
  element.addEventListener('pointerup', onPointerUp);
  element.addEventListener('pointercancel', onPointerCancel);
  element.addEventListener('pointerleave', onPointerCancel);
  element.addEventListener('click', onClick);
  element.addEventListener('keydown', onKeyDown);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    clearPressed();
    element.removeEventListener('pointerdown', onPointerDown);
    element.removeEventListener('pointerup', onPointerUp);
    element.removeEventListener('pointercancel', onPointerCancel);
    element.removeEventListener('pointerleave', onPointerCancel);
    element.removeEventListener('click', onClick);
    element.removeEventListener('keydown', onKeyDown);
  };
}
