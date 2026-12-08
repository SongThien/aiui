export const CHAT_PAGE_TURNS = 15;

export function startsChatTurn(message) {
  return (message.role === 'user' && !message.steering) || (message.role === 'assistant' && Boolean(message.alarm));
}

export function chatWindowStart(messages, end = messages.length) {
  let turns = 0;
  for (let index = end - 1; index >= 0; index--) {
    if (startsChatTurn(messages[index]) && ++turns === CHAT_PAGE_TURNS) return index;
  }
  return 0;
}
