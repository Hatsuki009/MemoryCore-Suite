import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// Some Windows installations allocate low dynamic ports that fetch rejects.
// Only choose an alternative for an explicitly ephemeral server.
export async function listenHttp(server, host, port) {
  const ephemeral = process.platform === 'win32' && port === 0;
  for (let attempt = 0; ; attempt++) {
    const candidate = ephemeral ? randomInt(49152, 65536) : port;
    try {
      server.listen(candidate, host);
      await once(server, 'listening');
      const actual = server.address().port;
      return { host, port: actual, url: `http://${host}:${actual}` };
    } catch (err) {
      if (!ephemeral || attempt >= 7 || !['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    }
  }
}
