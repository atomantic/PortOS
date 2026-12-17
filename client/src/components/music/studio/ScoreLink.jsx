import { Link, useInRouterContext } from '../../../lib/router/index.js';
import { scoreStarter } from './scoreStarters';

export default function ScoreLink({ input }) {
  const linked = useInRouterContext();
  if (!linked) return null;
  const starter = scoreStarter(input);
  if (!starter) return null;
  return (
    <Link to="/music/daw/code/synth" state={{ synthStarter: input }}
      className="inline-flex min-h-11 items-center rounded border border-port-border px-2 py-1 text-xs text-port-accent hover:border-port-accent">
      Compose · {starter.title}
    </Link>
  );
}
