/** What each call that wrote a tune's code was sent: the first try, then the correction when there was one. */
import SentPromptPanel from '../media/SentPromptPanel';

const LABELS = ['Exact prompt that wrote the code', 'Exact prompt that asked for a correction'];

export default function CodePrompts({ prompts = [] }) {
  return prompts.map(({ sentPrompt, promptAdditions }, index) => (
    <details key={LABELS[index]} className="text-xs">
      <summary className="cursor-pointer py-2 text-sm text-port-accent">{LABELS[index]}</summary>
      <SentPromptPanel sentPrompt={sentPrompt} additions={promptAdditions} alwaysShowFull initiallyExpanded />
    </details>
  ));
}
