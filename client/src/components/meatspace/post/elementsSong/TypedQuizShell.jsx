import ProgressBar from '../../../ui/ProgressBar.jsx';
import { ChevronLeft, Check, SkipForward } from '../../../icons';
import PostCompletionActions from '../PostCompletionActions';

export default function TypedQuizShell({
  session, totalCount, title, completeTitle, resultUnit, subtitle,
  progressLabel, progressValueText, cardClassName = 'p-6', prompt,
  wrongVerdictText, verdictClassName = 'text-sm', verdictExtra,
  inputHint, inputPlaceholder, inputAriaLabel, inputClassName, inputAutoComplete,
  nextLabel = 'Next', completionExtra, onBack, onCheck,
}) {
  const {
    idx, answer, setAnswer, showResult, results, inputRef, verdictRef,
    isDone, saveError, save, next, finishEarly, correctCount, scoredCount, pct, scoreColor,
  } = session;

  const inputElement = (
    <input
      ref={inputRef}
      type="text"
      value={answer}
      onChange={e => setAnswer(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') onCheck(); }}
      placeholder={inputPlaceholder}
      aria-label={inputAriaLabel}
      autoComplete={inputAutoComplete}
      className={inputClassName}
    />
  );

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
          <ChevronLeft size={20} />
        </button>
        <h2 className={`${isDone ? 'text-xl' : 'text-lg'} font-bold text-white`}>{isDone ? completeTitle : title}</h2>
        {!isDone && (
          <div className="flex items-center gap-3 ml-auto">
            {results.length > 0 && (
              <button
                type="button"
                onClick={finishEarly}
                className="port-btn port-btn-secondary px-2.5 py-1 text-xs"
              >
                Finish &amp; save
              </button>
            )}
            <span className="text-gray-500 text-sm">{idx + 1} / {totalCount}</span>
          </div>
        )}
      </div>

      {isDone ? (
        <>
          <div className="bg-port-card border border-port-border rounded-lg p-6 text-center">
            <div className={`text-5xl font-bold font-mono ${scoreColor} mb-2`}>{pct}%</div>
            <div className="text-gray-400 text-sm">{correctCount} of {scoredCount}{resultUnit ? ` ${resultUnit}` : ''} correct</div>
          </div>
          {completionExtra}
          {saveError && <p role="alert" className="text-sm text-port-error">{saveError}</p>}
          <PostCompletionActions onSave={() => save(false)} onContinue={() => save(true)} />
        </>
      ) : (
        <>
          {subtitle && <p className="text-sm text-gray-400">{subtitle}</p>}
          <ProgressBar
            percent={((idx + 1) / totalCount) * 100}
            label={progressLabel}
            valueText={progressValueText}
            tone="success"
            track="border"
          />

          <div className={`bg-port-card border border-port-border rounded-lg ${cardClassName}`}>
            {prompt}

            <div ref={verdictRef} role="status" aria-live="polite" tabIndex={-1} className="outline-hidden">
              {showResult && (verdictExtra ? (
                <div className="space-y-2 mt-4">
                  <div className={`${verdictClassName} ${showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
                    {showResult === 'correct' ? 'Correct!' : wrongVerdictText}
                  </div>
                  {verdictExtra}
                </div>
              ) : (
                <div className={`${verdictClassName} ${showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
                  {showResult === 'correct' ? 'Correct!' : wrongVerdictText}
                </div>
              ))}
            </div>
            {!showResult && (inputHint ? (
              <div className="mt-4">
                <div className="text-gray-400 text-xs mb-1">{inputHint}</div>
                {inputElement}
              </div>
            ) : inputElement)}
          </div>

          <div className="flex gap-3">
            {showResult ? (
              <button onClick={next} className="port-btn port-btn-primary flex-1 flex gap-2">{nextLabel}</button>
            ) : (
              <>
                <button onClick={() => onCheck()} disabled={!answer.trim()} className="port-btn port-btn-primary flex-1 flex gap-2">
                  <Check size={16} /> Check
                </button>
                <button
                  aria-label="Skip"
                  onClick={() => onCheck(true)}
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-4 py-2.5 bg-port-card border border-port-border rounded-lg text-gray-400 hover:text-white transition-colors"
                >
                  <SkipForward size={16} />
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
