import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ModalWrapper } from '../../../src/components/ui/ModalWrapper';

describe('ModalWrapper', () => {
  it('renders title and children', () => {
    render(
      <ModalWrapper title="Test Modal" onClose={vi.fn()}>
        <p>Modal content</p>
      </ModalWrapper>
    );
    expect(screen.getByText('Test Modal')).toBeInTheDocument();
    expect(screen.getByText('Modal content')).toBeInTheDocument();
  });

  it('calls onClose when close button clicked', () => {
    const onClose = vi.fn();
    render(
      <ModalWrapper title="Close Test" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    const closeButton = screen.getByRole('button');
    fireEvent.click(closeButton);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('calls onClose when backdrop clicked', () => {
    const onClose = vi.fn();
    const { container } = render(
      <ModalWrapper title="Backdrop Test" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    // Click the backdrop (outermost fixed div)
    const backdrop = container.firstChild as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not call onClose when modal content clicked', () => {
    const onClose = vi.fn();
    render(
      <ModalWrapper title="Propagation Test" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    fireEvent.click(screen.getByText('Content'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('applies maxWidth class', () => {
    const { container } = render(
      <ModalWrapper title="Width Test" onClose={vi.fn()} maxWidth="lg">
        <p>Content</p>
      </ModalWrapper>
    );
    const modal = container.querySelector('.max-w-lg');
    expect(modal).toBeInTheDocument();
  });

  it('applies default maxWidth of md', () => {
    const { container } = render(
      <ModalWrapper title="Default Width" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    const modal = container.querySelector('.max-w-md');
    expect(modal).toBeInTheDocument();
  });

  it('applies headerBorder when set', () => {
    const { container } = render(
      <ModalWrapper title="Border Test" onClose={vi.fn()} headerBorder>
        <p>Content</p>
      </ModalWrapper>
    );
    const header = container.querySelector('.border-b');
    expect(header).toBeInTheDocument();
  });

  it('applies custom className', () => {
    const { container } = render(
      <ModalWrapper title="Class Test" onClose={vi.fn()} className="custom-class">
        <p>Content</p>
      </ModalWrapper>
    );
    const modal = container.querySelector('.custom-class');
    expect(modal).toBeInTheDocument();
  });

  it('uses default animate-modal-enter animation', () => {
    const { container } = render(
      <ModalWrapper title="Animation Test" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    const modal = container.querySelector('.animate-modal-enter');
    expect(modal).toBeInTheDocument();
  });

  it('applies custom animation class', () => {
    const { container } = render(
      <ModalWrapper title="Custom Anim" onClose={vi.fn()} animation="animate-fade-in">
        <p>Content</p>
      </ModalWrapper>
    );
    expect(container.querySelector('.animate-fade-in')).toBeInTheDocument();
    expect(container.querySelector('.animate-modal-enter')).not.toBeInTheDocument();
  });

  it('exposes role=dialog with aria-modal and aria-label', () => {
    render(
      <ModalWrapper title="Dialog Aria" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    const dialog = screen.getByRole('dialog', { name: 'Dialog Aria' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('closes when Escape is pressed', () => {
    const onClose = vi.fn();
    render(
      <ModalWrapper title="Escape Test" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not close on unrelated keys', () => {
    const onClose = vi.fn();
    render(
      <ModalWrapper title="Other Key" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.keyDown(document, { key: 'a' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('removes the Escape listener on unmount', () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <ModalWrapper title="Cleanup Test" onClose={onClose}>
        <p>Content</p>
      </ModalWrapper>
    );
    unmount();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sets type="button" on the close button', () => {
    render(
      <ModalWrapper title="Button Type Test" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    const closeButton = screen.getByRole('button', { name: 'Close' });
    expect(closeButton).toHaveAttribute('type', 'button');
  });

  it('locks body scroll on mount and restores it on unmount', () => {
    document.body.style.overflow = '';
    const { unmount } = render(
      <ModalWrapper title="Scroll Lock Test" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('moves focus to the modal container on mount and restores focus to trigger on unmount', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open modal';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { container, unmount } = render(
      <ModalWrapper title="Focus Restore Test" onClose={vi.fn()}>
        <button type="button">Action</button>
      </ModalWrapper>
    );

    const modalPanel = container.querySelector('[tabindex="-1"]') as HTMLElement;
    expect(document.activeElement).toBe(modalPanel);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('preserves child autoFocus on mount and skips restoring focus if trigger was disconnected', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const { unmount } = render(
      <ModalWrapper title="AutoFocus Test" onClose={vi.fn()}>
        <input autoFocus aria-label="Primary input" />
      </ModalWrapper>
    );

    const input = screen.getByLabelText('Primary input');
    expect(document.activeElement).toBe(input);

    trigger.remove();
    unmount();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('handles non-HTMLElement activeElement gracefully on mount and unmount', () => {
    const activeElementSpy = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(null);
    const { unmount } = render(
      <ModalWrapper title="Null ActiveElement" onClose={vi.fn()}>
        <p>Content</p>
      </ModalWrapper>
    );
    activeElementSpy.mockRestore();
    expect(() => unmount()).not.toThrow();
  });

  it('traps Tab and Shift+Tab focus within modal focusable elements', () => {
    const { container } = render(
      <ModalWrapper title="Focus Trap Test" onClose={vi.fn()}>
        <input aria-label="First input" />
        <button type="button">Confirm</button>
      </ModalWrapper>
    );

    const modalPanel = container.querySelector('[tabindex="-1"]') as HTMLElement;
    const closeButton = screen.getByRole('button', { name: 'Close' });
    const firstInput = screen.getByLabelText('First input');
    const confirmButton = screen.getByRole('button', { name: 'Confirm' });

    // Shift+Tab from container wraps to last focusable
    modalPanel.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);

    // Tab from last focusable wraps to first focusable (Close button)
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);

    // Shift+Tab from first focusable wraps to last focusable
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);

    // Tab / Shift+Tab from a middle focusable does not force-wrap
    firstInput.focus();
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(false);

    const shiftTabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(false);

    // Tab / Shift+Tab when focus escaped outside modal pulls focus back inside
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    outsideButton.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);

    outsideButton.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);
    outsideButton.remove();
  });
});
