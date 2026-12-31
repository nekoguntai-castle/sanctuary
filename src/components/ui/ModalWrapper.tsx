/**
 * ModalWrapper Component
 *
 * Shared modal backdrop + container + header pattern used across
 * ~29 modal components. Provides consistent styling, accessibility,
 * and backdrop-click-to-close behavior.
 */

import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { lockBodyScroll } from '../../utils/bodyScrollLock';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function trapModalFocus(container: HTMLElement, event: KeyboardEvent): void {
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  const isOutside = !container.contains(active);

  if (event.shiftKey) {
    if (isOutside || active === container || active === first) {
      event.preventDefault();
      last.focus();
    }
    return;
  }

  if (isOutside || active === last) {
    event.preventDefault();
    first.focus();
  }
}

const MAX_WIDTH_CLASSES = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-xl',
  '2xl': 'max-w-2xl',
} as const;

interface ModalWrapperProps {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidth?: keyof typeof MAX_WIDTH_CLASSES;
  /** Extra classes for the modal container */
  className?: string;
  /** Show border-b under the header (use for modals with distinct content sections) */
  headerBorder?: boolean;
  /** Entry animation class (default: animate-modal-enter) */
  animation?: string;
  /** Disable backdrop click, Escape key, and header close button while an operation is in flight */
  closeDisabled?: boolean;
}

export function ModalWrapper({
  title,
  onClose,
  children,
  maxWidth = 'md',
  className = '',
  headerBorder = false,
  animation = 'animate-modal-enter',
  closeDisabled = false,
}: ModalWrapperProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => lockBodyScroll(), []);

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const container = containerRef.current as HTMLElement;
    if (!container.contains(document.activeElement)) {
      container.focus();
    }

    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!closeDisabled) {
          onClose();
        }
        return;
      }
      if (event.key === 'Tab') {
        trapModalFocus(containerRef.current as HTMLElement, event);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [closeDisabled, onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
      onClick={() => {
        if (!closeDisabled) {
          onClose();
        }
      }}
    >
      <div
        ref={containerRef}
        tabIndex={-1}
        className={`surface-elevated rounded-xl w-full ${MAX_WIDTH_CLASSES[maxWidth]} max-h-[90vh] overflow-y-auto shadow-xl border border-sanctuary-200 dark:border-sanctuary-700 outline-none ${animation} ${className}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className={`flex items-center justify-between p-6 ${
            headerBorder
              ? 'border-b border-sanctuary-100 dark:border-sanctuary-800'
              : 'pb-0'
          }`}
        >
          <h3 className="text-lg font-medium text-sanctuary-900 dark:text-sanctuary-100">
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={closeDisabled}
            aria-label="Close"
            className="p-1 text-sanctuary-400 hover:text-sanctuary-600 dark:hover:text-sanctuary-300 rounded disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-6 pt-4">{children}</div>
      </div>
    </div>
  );
}
