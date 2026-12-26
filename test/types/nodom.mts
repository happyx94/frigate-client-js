// Compiled with lib ES2022 only and no @types/node: the .d.ts files must not need DOM globals.
import { FrigateClient, type ResponseLike } from 'frigate-client';

const c = new FrigateClient('http://frigate:5000', {
  fetch: async (): Promise<ResponseLike> => {
    throw new Error('x');
  },
});
void c.events();
