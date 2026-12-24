// Collects command palette action inputs with item, error, submitting, onRun, and onBack.

import LimitedTextarea, { isTextOverLimit } from './ui/LimitedTextarea.jsx';
import FormAlert from './ui/FormAlert.jsx';
import { useEffect, useId, useRef, useState } from 'react';
import { Loader2 } from './icons';
import { modKey } from '../lib/platform';

const MULTILINE_FIELDS = new Set(['text', 'prompt', 'negativePrompt', 'note', 'notes', 'question', 'task']);
const FIELD_CLASS = 'w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus-visible:outline-2 focus-visible:outline-port-accent';
const BUTTON_CLASS = 'min-h-10 rounded-lg border border-port-border px-3 py-2 text-sm text-white hover:bg-white/10 pointer-coarse:min-h-11';

function fieldLabel(name) {
  const label = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const isMultiline = (name, schema, capture) => !capture && schema.type === 'string' && !schema.enum && MULTILINE_FIELDS.has(name);

function ActionField({ name, schema, required, firstRef, capture, submitting, error }) {
  const id = useId();
  const label = capture ? 'Capture to Brain' : schema.title || fieldLabel(name);
  const isNumber = schema.type === 'number' || schema.type === 'integer';
  const multiline = isMultiline(name, schema, capture);
  const hasHelp = Boolean(schema.description || multiline);
  const hasError = Boolean(error);
  const describedBy = [hasHelp ? `${id}-help` : null, hasError ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;
  const inputProps = {
    name,
    ref: firstRef,
    required,
    'aria-invalid': hasError ? 'true' : undefined,
    'aria-describedby': describedBy,
    className: FIELD_CLASS,
  };
  let control;
  if (schema.enum) {
    control = (
      <select id={id} {...inputProps} defaultValue="">
        <option value="">{required ? 'Choose an option' : 'Use default'}</option>
        {schema.enum.map((value, index) => <option key={index} value={index}>{String(value)}</option>)}
      </select>
    );
  } else if (schema.type === 'boolean') {
    // An unchecked required checkbox represents false. Native required
    // checkbox validation would only allow true.
    control = <input id={id} {...inputProps} type="checkbox" required={undefined} className="size-5 accent-port-accent" />;
  } else if (multiline) {
    control = <LimitedTextarea id={id} {...inputProps} rows={3} minLength={schema.minLength} limit={schema.maxLength} />;
  } else {
    control = (
      <input
        id={id}
        {...inputProps}
        type={isNumber ? 'number' : 'text'}
        min={schema.minimum}
        max={schema.maximum}
        step={isNumber ? (schema.type === 'integer' ? 1 : 'any') : undefined}
        minLength={schema.minLength}
        maxLength={schema.maxLength}
        placeholder={capture ? 'Thought or URL…' : undefined}
        readOnly={capture && submitting}
      />
    );
  }
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <label htmlFor={id} className="text-sm font-medium text-white">{label}</label>
        <span className="text-xs text-gray-400">{required ? 'Required' : 'Optional'}</span>
      </div>
      {control}
      {hasHelp && (
        <p id={`${id}-help`} className="wrap-anywhere text-xs text-gray-400">
          {schema.description}{multiline && <span className="block">{modKey}+Enter to submit</span>}
        </p>
      )}
      {hasError && (
        <p id={`${id}-error`} role="alert" className="wrap-anywhere text-sm text-port-error">
          {error}
        </p>
      )}
    </div>
  );
}

export default function PaletteActionForm({ item, error, submitting, onRun, onBack }) {
  const headingId = useId();
  const formErrorId = useId();
  const firstRef = useRef(null);
  const runRef = useRef(null);
  const [confirmation, setConfirmation] = useState(null);
  const [fieldError, setFieldError] = useState(null);
  const [overLimit, setOverLimit] = useState(false);
  const fields = Object.entries(item.parameters?.properties ?? {});
  const required = item.parameters?.required ?? [];
  const capture = item.id === 'brain_capture';
  const hasOverLimitText = data => fields.some(([name, schema]) =>
    isMultiline(name, schema, capture) && isTextOverLimit(data.get(name), schema.maxLength));

  useEffect(() => {
    (firstRef.current ?? runRef.current)?.focus();
  }, []);

  function submit(event) {
    event.preventDefault();
    if (submitting || confirmation) return;

    const data = new FormData(event.currentTarget);
    if (hasOverLimitText(data)) return;
    const entries = [];
    for (const [name, schema] of fields) {
      const value = data.get(name);
      if (!schema.enum && schema.type === 'boolean') {
        if (value !== null || required.includes(name)) entries.push([name, value !== null]);
      } else if (value?.trim()) {
        let arg = value;
        if (schema.enum) arg = schema.enum[Number(value)];
        else if (schema.type === 'number' || schema.type === 'integer') arg = Number(value);
        else if (capture) arg = value.trim();
        entries.push([name, arg]);
      } else if (required.includes(name)) {
        setFieldError({
          name,
          message: `${capture ? 'Capture to Brain' : schema.title || fieldLabel(name)} is required.`,
        });
        event.currentTarget.elements.namedItem(name)?.focus();
        return;
      }
    }
    const args = Object.fromEntries(entries);
    if (item.destructive === true) {
      setConfirmation(args);
    } else {
      if (capture) firstRef.current?.focus();
      onRun(item, args);
    }
  }

  function handleKeyDown(event) {
    if (event.key !== 'Enter') return;
    // Leave native select and button activation alone. Textareas keep plain Enter
    // for editing. requestSubmit preserves native bounds and required validation.
    const tag = event.target.tagName;
    if (tag !== 'INPUT' && !(tag === 'TEXTAREA' && (event.metaKey || event.ctrlKey))) return;
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }

  const buttonLabel = capture ? 'Capture' : 'Run';
  const confirmLabel = item.id === 'pm2_restart' ? 'Confirm restart' : 'Confirm action';
  return (
    <form
      aria-labelledby={headingId}
      aria-describedby={error ? formErrorId : undefined}
      onSubmit={submit}
      onKeyDown={handleKeyDown}
      onChange={event => {
        setOverLimit(hasOverLimitText(new FormData(event.currentTarget)));
        setFieldError(null);
        setConfirmation(null);
      }}
      className="flex min-h-0 flex-col"
    >
      <h2 id={headingId} className="shrink-0 wrap-anywhere border-b border-port-border px-4 py-3 font-medium text-white">{item.label}</h2>
      <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-3">
        {fields.map(([name, schema], index) => (
          <ActionField
            key={name}
            name={name}
            schema={schema}
            required={required.includes(name)}
            firstRef={index === 0 ? firstRef : undefined}
            capture={capture}
            submitting={submitting}
            error={fieldError?.name === name ? fieldError.message : ''}
          />
        ))}
      </div>
      <div className="shrink-0 space-y-2 border-t border-port-border px-4 py-3">
        <FormAlert id={formErrorId} as="p" className="max-h-20 overflow-y-auto wrap-anywhere text-sm text-port-error">
          {error}
        </FormAlert>
        {confirmation && (
          <p role="status" className="wrap-anywhere text-sm text-gray-300">
            {item.id === 'pm2_restart'
              ? `Restart the background service matching “${confirmation.name}”?`
              : 'Confirm this action before it runs.'}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            ref={runRef}
            type={confirmation ? 'button' : 'submit'}
            onClick={confirmation ? () => {
              if (submitting) return;
              onRun(item, confirmation);
              setConfirmation(null);
            } : undefined}
            aria-label={capture ? 'Capture thought' : undefined}
            disabled={overLimit}
            aria-disabled={submitting || overLimit || undefined}
            className="port-btn port-btn-tint flex min-h-10 items-center gap-2 rounded-lg px-3 py-2 text-sm aria-disabled:opacity-50 pointer-coarse:min-h-11"
          >
            {submitting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {submitting ? 'Running…' : confirmation ? confirmLabel : buttonLabel}
          </button>
          <button type="button" onClick={onBack} className={BUTTON_CLASS}>Back <span className="text-gray-400">(Esc)</span></button>
        </div>
      </div>
    </form>
  );
}
