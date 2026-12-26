import frigate = require('frigate-client');

const c = new frigate.FrigateClient('http://frigate:5000');
const p: Promise<string> = c.version();
const m = frigate.decodeWS({ topic: 'available', payload: 'online' });
void [p, m];
