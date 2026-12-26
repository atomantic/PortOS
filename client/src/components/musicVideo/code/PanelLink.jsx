import { Link, useSearchParams } from '../../../lib/router/index.js';

/** A link that opens a drawer over the step on screen, by setting one parameter of the page address. */
export default function PanelLink({ param, value, ...link }) {
  const [searchParams] = useSearchParams();
  const search = new URLSearchParams(searchParams);
  search.set(param, value);
  return <Link to={{ search: `?${search}` }} {...link} />;
}
