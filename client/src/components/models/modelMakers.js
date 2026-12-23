/**
 * The company that makes a model, read from the start of its name, with the color the comparison
 * gives that company everywhere.
 *
 * Eight colors are the most that stay apart from each other, also with a color vision deficiency,
 * on both a white and a near-black card. The companies with the most published results have them.
 * Every other model is "Other", so no two companies ever share a color.
 */
const MAKERS = [
  { name: 'Anthropic', color: '#aa4438', pattern: /^claude/ },
  { name: 'OpenAI', color: '#23a141', pattern: /^(gpt|o\d)/ },
  { name: 'Google', color: '#336aac', pattern: /^gem(ini|ma)/ },
  { name: 'Alibaba', color: '#bb6ffd', pattern: /^qwen/ },
  { name: 'xAI', color: '#eb638a', pattern: /^grok/ },
  { name: 'DeepSeek', color: '#7846ed', pattern: /^deepseek/ },
  { name: 'Meta', color: '#0ba1af', pattern: /^(muse|llama)/ },
  { name: 'Z.ai', color: '#bf218d', pattern: /^glm/ },
];
const OTHER = { name: 'Other', color: 'rgb(var(--port-text-muted))' };

/** `{ name, color }` for a model id or name. An organization prefix such as `org/` is ignored. */
export const modelMaker = (model) => {
  const name = String(model).toLowerCase().split('/').pop();
  return MAKERS.find(({ pattern }) => pattern.test(name)) ?? OTHER;
};
