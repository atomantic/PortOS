import TakeNote from '../../shotStudio/TakeNote.jsx';
import TakeMediaImage from '../TakeMediaImage.jsx';

/** A scene take's reasons and note (see `shotStudio/TakeNote.jsx`), beside its thumbnail. */
export default function SceneTakeNote({ take, ...props }) {
  return (
    <TakeNote {...props} note={take.note || ''} reasons={take.reasons}
      thumbnail={<TakeMediaImage take={take} alt="" className="hidden aspect-video h-9 shrink-0 rounded bg-black object-cover sm:block" />} />
  );
}
