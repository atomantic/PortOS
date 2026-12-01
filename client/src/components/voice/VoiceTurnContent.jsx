import VoiceImageChips from './VoiceImageChips';
import VoiceSourceCards from './VoiceSourceCards';

export default function VoiceTurnContent({ turn }) {
  return (
    <>
      {turn.text}
      <VoiceImageChips images={turn.images} className="mt-1" />
      <VoiceSourceCards cards={turn.sourceCards} />
    </>
  );
}
