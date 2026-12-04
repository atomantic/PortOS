/** Interactive y/N prompt on the terminal, shared by the setup-* scripts. Resolves true only for "y"/"yes". Builtins only. */
import { createInterface } from 'node:readline';

export function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(/^y(es)?$/i.test(answer.trim())); }));
}
