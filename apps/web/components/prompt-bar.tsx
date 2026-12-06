"use client";

/**
 * Prompt composer adapted from Mandate's PromptBar.
 *
 * Mandate, Copyright 2026 Mandate contributors, Apache License 2.0.
 * apps/web/components/react-bits/prompt-bar.tsx at 80da946.
 * Autosize, Enter to send, and Shift+Enter for a new line are kept.
 * The glyph animation needed the motion package, so the icon stays an arrow.
 */

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import "./prompt-bar.css";

export type PromptBarProps = {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  placeholder?: string;
  busy?: boolean;
  disabled?: boolean;
  maxRows?: number;
  label?: string;
  hint?: string;
  sendLabel?: string;
  id?: string;
};

/**
 * Renders the natural-language field. Sending does not authorize a payment.
 *
 * Inputs:
 *   props.value - Current text.
 *   props.onChange - Called with the edited text.
 *   props.onSend - Called for Enter or the send button.
 *   props.busy - Disables sending while a draft is being read.
 *   props.maxRows - Tallest the field may grow, in text rows.
 *
 * Returns:
 *   The composer.
 *
 * Errors: None.
 */
export function PromptBar({
  value,
  onChange,
  onSend,
  placeholder = "Send 100 USDC to Mom.",
  busy = false,
  disabled = false,
  maxRows = 6,
  label = "Payment instruction",
  hint = "Enter to read the draft. Shift+Enter for a new line. This does not send money.",
  sendLabel = "Read instruction",
  id = "payment-instruction",
}: PromptBarProps): ReactNode {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [pressed, setPressed] = useState(false);
  const canSend = value.trim().length > 0 && !disabled && !busy;

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.style.height = "0px";
    const maximum = 24 * maxRows;
    input.style.height = `${Math.min(input.scrollHeight, maximum)}px`;
    input.style.overflowY = input.scrollHeight > maximum ? "auto" : "hidden";
  }, [maxRows, value]);

  /**
   * Sends on Enter and keeps Shift+Enter as a newline.
   *
   * Inputs:
   *   event - Key event from the textarea.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (canSend) onSend();
    }
  }

  return (
    <div className="payblo-prompt" data-busy={busy ? "" : undefined}>
      <div className="payblo-prompt__field" onClick={() => inputRef.current?.focus()}>
        <label className="payblo-prompt__label--hidden" htmlFor={id}>{label}</label>
        <textarea
          ref={inputRef}
          id={id}
          className="payblo-prompt__input"
          rows={1}
          value={value}
          maxLength={2000}
          placeholder={placeholder}
          disabled={disabled}
          aria-busy={busy}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="payblo-prompt__footer">
          <span>{hint}</span>
          <button
            type="button"
            className="payblo-prompt__send"
            disabled={!canSend}
            aria-label={sendLabel}
            data-armed={canSend ? "" : undefined}
            data-pressed={pressed ? "" : undefined}
            onPointerDown={() => setPressed(true)}
            onPointerUp={() => setPressed(false)}
            onPointerCancel={() => setPressed(false)}
            onPointerLeave={() => setPressed(false)}
            onClick={(event) => {
              event.stopPropagation();
              onSend();
            }}
          >
            <svg className="payblo-prompt__glyph" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 4.5 L18.5 11 L14.25 11 L14.25 19.5 L9.75 19.5 L9.75 11 L5.5 11 Z" fill="currentColor" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
