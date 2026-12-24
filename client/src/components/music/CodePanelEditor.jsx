import StudioEditor from './studio/StudioEditor';
import ScoreStage from './ScoreStage';
import { GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';
import {
  DEFAULT_LAYER_GAIN, LAYER_GAIN_MAX, LAYER_GAIN_MIN, LAYER_GAIN_STEP,
  NON_SIMPLE_STACK_MESSAGE, formatLayerGain,
} from './codeLayers';

import { LANGUAGES } from './codePanelLanguages';

const extractErrorLine = (message) => {
  if (typeof message !== 'string') return null;
  const match = message.match(/\bline\s*:?\s*(\d+)\b/i)
    || message.match(/\((\d+):\d+\)/)
    || message.match(/:(\d+):\d+\b/);
  if (!match) return null;
  const line = Number(match[1]);
  return Number.isInteger(line) && line > 0 ? line : null;
};

const lineStart = (lines, lineNumber) => lines.slice(0, lineNumber - 1).reduce((at, line) => at + line.length + 1, 0);

/** Brings a line of the code editor into view. Focus and selection stay where they are. */
export const scrollToLine = (textarea, lineNumber) => {
  const box = textarea.closest('[data-studio-editor]');
  const count = textarea.value.split('\n').length;
  // The field never scrolls itself; its outer box does.
  if (!box || count < 2) return;
  const lineHeight = textarea.scrollHeight / count;
  const top = (lineNumber - 1) * lineHeight;
  if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - lineHeight * 2) {
    box.scrollTop = Math.max(0, top - box.clientHeight / 3);
  }
};

/** Puts the caret at the start of a line. A selected line would be replaced by the next key, such as Space for Play. */
export const goToLine = (textarea, lineNumber) => {
  const start = lineStart(textarea.value.split('\n'), lineNumber);
  textarea.focus();
  textarea.setSelectionRange(start, start);
  scrollToLine(textarea, lineNumber);
};

export const selectErrorLine = (textarea, message) => {
  if (!textarea) return;
  const lineNumber = extractErrorLine(message);
  if (!lineNumber) return;
  const lines = textarea.value.split('\n');
  if (lineNumber > lines.length) return;
  const start = lineStart(lines, lineNumber);
  const active = document.activeElement;
  if (active !== textarea && (!active || active === document.body || active.tagName === 'BUTTON')) {
    textarea.focus();
  }
  textarea.setSelectionRange(start, start + lines[lineNumber - 1].length);
  scrollToLine(textarea, lineNumber);
};

function LayerGains({ frame, disabled }) {
  const { parsedLayers, draftGains, handleLayerSliderChange, handleLayerSliderKeyUp, commitLayerGain } = frame;
  if (!parsedLayers || parsedLayers.empty) return null;
  return parsedLayers.ok ? (
    <div role="region" aria-label="Layer gain mixer" className="rounded border border-port-border bg-port-bg/60 p-3 space-y-2">
      <span className={LABEL_CLASS}>Layer gains</span>
      <div className="space-y-2">
        {parsedLayers.layers.map((layer) => {
          const sliderId = `music-code-layer-gain-${layer.index}`;
          const value = draftGains[layer.index] ?? layer.gain ?? DEFAULT_LAYER_GAIN;
          return (
            <div key={layer.index} className="flex items-center gap-3 min-w-0">
              <label htmlFor={sliderId} className="w-28 shrink-0 truncate font-mono text-xs text-port-text" title={layer.label}>
                {layer.label}
              </label>
              <input
                id={sliderId}
                type="range"
                min={LAYER_GAIN_MIN}
                max={LAYER_GAIN_MAX}
                step={LAYER_GAIN_STEP}
                value={value}
                disabled={disabled}
                onChange={(event) => handleLayerSliderChange(layer.index, event.target.value)}
                onPointerUp={(event) => commitLayerGain(layer.index, Number(event.currentTarget.value))}
                onKeyUp={(event) => handleLayerSliderKeyUp(layer.index, event)}
                onBlur={() => commitLayerGain(layer.index)}
                className="min-w-0 flex-1 accent-port-accent"
              />
              <span className="w-10 shrink-0 text-right font-mono text-xs tabular-nums text-port-text">
                {formatLayerGain(value)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  ) : (
    <p className="text-xs text-port-text-muted">{NON_SIMPLE_STACK_MESSAGE}</p>
  );
}

export function CodeLanguagePicker({ language, locked, switchLanguage }) {
  return (
    <div role="group" aria-label="Code language" className="flex gap-2">
      {Object.entries(LANGUAGES).map(([id, { label }]) => (
        <button
          key={id}
          type="button"
          aria-pressed={language === id}
          onClick={() => switchLanguage(id)}
          disabled={locked}
          className={language === id ? PRIMARY_BTN : GHOST_BTN}
        >
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}

export function PanelEditor({ score, code, locked, lang, editorRef, replaceCode, frame, rememberCode, isScoreEngine,
  language, disabled }) {
  const { scorePlayback, laneNames, refreshScore, songKey, scoreRefresh, setScorePlayback } = score;
  return (
    <>
      <div>
        <label htmlFor="music-code-editor" className={LABEL_CLASS}>{lang.label} code</label>
        <StudioEditor
          editorRef={editorRef}
          id="music-code-editor"
          value={code}
          onChange={(event) => replaceCode(event.target.value, { typing: true })}
          onKeyDown={frame.handleEditorKeyDown}
          onBlur={() => { rememberCode(code); refreshScore(); }}
          disabled={locked}
          maxLength={MUSIC_CODE_MAX}
          placeholder={lang.placeholder}
          laneNames={laneNames}
          meter={isScoreEngine ? scorePlayback?.controls?.trackPeaks : null}
          playing={isScoreEngine && !!scorePlayback?.playing}
        />
      </div>

      <LayerGains frame={frame} disabled={locked} />

      {frame.frameError && (
        <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-3 py-2 font-mono text-xs text-port-error">
          {frame.frameError}
        </p>
      )}

      {isScoreEngine && (
        <ScoreStage
          key={`${language}-${songKey}`}
          refreshKey={scoreRefresh}
          code={code}
          disabled={disabled}
          onErrorLine={(message) => selectErrorLine(editorRef.current, message)}
          onPlayback={setScorePlayback}
        />
      )}
    </>
  );
}
