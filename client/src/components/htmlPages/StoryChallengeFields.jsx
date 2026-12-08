import { htmlStoryDirectedRenderPrompt, htmlStoryRequests } from '../../../../server/lib/htmlStoryBench.js';

/** Preview the exact fixed brief, or the two requests with a slot for the Director response. */
export default function StoryChallengeFields({ challenge, seed, setSeed, problem, limit }) {
  const director = challenge.mode === 'director';
  const requests = htmlStoryRequests(challenge.id, seed);
  return (
    <section className="space-y-2" aria-label="Animated story setup">
      {director ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="html-story-seed" className="text-sm font-medium text-white">Creative seed</label>
            <button type="button" onClick={() => setSeed(challenge.brief)} className="inline-flex min-h-[44px] items-center rounded px-2 text-xs text-gray-400 hover:text-white">Reset seed</button>
          </div>
          <textarea
            id="html-story-seed"
            value={seed}
            onChange={(e) => setSeed(e.target.value)}
            rows={4}
            aria-invalid={Boolean(problem)}
            className="w-full resize-y rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-none"
          />
          <p className="text-xs text-gray-400">{seed.length}/{limit} characters. {challenge.seedNote || 'Every model gets the same seed and directs its own film.'}</p>
          {problem && <p role="alert" className="text-xs text-port-error">{problem}</p>}
        </>
      ) : (
        <>
          <h2 className="text-sm font-medium text-white">{challenge.brief.split('\n')[0]}</h2>
          <p className="text-xs text-gray-400">Every model gets the same locked brief. No planning pass.</p>
        </>
      )}
      <p className="text-xs text-gray-400">Compare story clarity, motion, lighting, the music choice, and how the picture syncs to it. Open a result full size to start audio. The automated checks only score the HTML structure.</p>
      <details className="rounded-lg border border-port-border bg-port-bg px-3 py-2 text-xs text-gray-400">
        <summary className="cursor-pointer text-gray-300">Show the full {director ? 'prompts' : 'prompt'}</summary>
        {director && (
          <>
            <p className="mt-2">1. Director request</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{requests.plan}</pre>
          </>
        )}
        <p className="mt-2">{director ? '2. Render request' : 'Render request'}</p>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{director
          ? htmlStoryDirectedRenderPrompt('[the model’s production brief]', requests.render)
          : requests.render}</pre>
      </details>
    </section>
  );
}
