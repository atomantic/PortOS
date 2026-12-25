/** A local web server that shows a browser test whether a page reached the network. */
import { createServer } from 'node:http';

/** A local server that records what reaches it: `{ origin, hits, close }`. `page` is served at `/`, which is not a hit. */
export async function canaryServer(page = '') {
  const hits = [];
  const server = createServer((request, response) => {
    if (request.url !== '/' && request.url !== '/favicon.ico') hits.push(request.url);
    response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' }).end(request.url === '/' ? page : '');
  });
  server.on('upgrade', (request, socket) => { hits.push(request.url); socket.destroy(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}
