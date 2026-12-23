/** ConversationTranscript — an imported conversation message by message, scrolled to the one a search match opens. */

import { useEffect, useRef } from 'react';
import MarkdownOutput from '../cos/MarkdownOutput';

// The speaker names of the archived transcript (server/services/chatgptImport.js).
const ROLE_LABEL = { user: 'You', assistant: 'ChatGPT', system: 'System', tool: 'Tool' };

export default function ConversationTranscript({ messages, focusId }) {
  const focused = useRef(null);
  // The nearest scrolling box only: `scrollIntoView` would also shift the page's clipped layout boxes.
  useEffect(() => {
    const message = focused.current;
    if (message?.offsetParent) message.offsetParent.scrollTop = message.offsetTop;
  }, [focusId]);

  return (
    <ol className="divide-y divide-port-border">
      {messages.map((message) => {
        const isFocus = message.id === focusId;
        return (
          <li
            key={message.id}
            ref={isFocus ? focused : undefined}
            aria-current={isFocus ? 'location' : undefined}
            className={`py-4 ${isFocus ? 'border-l-2 border-l-port-accent pl-3' : ''}`}
          >
            <MarkdownOutput content={`**${ROLE_LABEL[message.role] || message.role}**:\n${message.text}`} />
          </li>
        );
      })}
    </ol>
  );
}
