/** One-time Google sign-in: `npm run auth`. */
import { authorizeInteractive } from './googleAuth.js';
import { getMyEmail } from './gmail.js';

await authorizeInteractive();
console.log(`Connected Google account: ${await getMyEmail()}`);
