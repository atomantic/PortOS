// Recognize standalone date, day and time questions shared by the Voice client and server.

const CLOCK_QUESTION = /^(?:what (day(?: of the week)?|date|time) (?:is it|it is|is today|are we on)|what(?:'s| is) (?:the )?(day(?: of the week)?|date|time)|what (?:the )?(day(?: of the week)?|date|time) is)(?: today| right now| now)?(?: please)?$/u;

export const voiceClockIntent = (text) => {
  const normalized = String(text ?? '').toLowerCase().replace(/’/gu, "'").replace(/[,.?!]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const phrase = normalized.replace(/^(?:please )?(?:(?:can|could) you )?tell me /u, '');
  const match = CLOCK_QUESTION.exec(phrase);
  return match && (!match[3] || phrase !== normalized) ? (match[1] ?? match[2] ?? match[3]).split(' ')[0] : null;
};
