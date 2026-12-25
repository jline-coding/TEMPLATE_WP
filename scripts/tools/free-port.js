/**
 * Finds a free port for the dev server. Checks the wildcard address, 127.0.0.1 and ::1:
 * "localhost" can be either of the last two, and another project's dev server may use only one.
 */
import { createServer } from 'net';

function canBind(options) {
  return new Promise((done) => {
    const server = createServer();
    // No IPv6 on this computer: nothing can be using ::1
    server.once('error', (err) => done(['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code)));
    server.once('listening', () => { server.close(() => done(true)); });
    server.listen({ ...options, exclusive: true });
  });
}

export async function findFreePort(start = 6868) {
  let port = start;
  for (let i = 0; i < 20; i++) {
    if (await canBind({ port }) && await canBind({ port, host: '127.0.0.1' }) && await canBind({ port, host: '::1' })) break;
    console.log(`⚠️ Port ${port} is in use, trying port ${port + 1}...`);
    port++;
  }
  return port;
}
