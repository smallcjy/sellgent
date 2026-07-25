import { browserExec } from './src/platform/browserExec.js';

console.log('Opening browser...');
const openResult = await browserExec('open', ['https://www.baidu.com']);
console.log('Open result:', JSON.stringify(openResult, null, 2));

console.log('\nTaking snapshot...');
const snapshotResult = await browserExec('snapshot', ['--boxes'], { sessionName: 'debug-session' });
console.log('Snapshot result:', JSON.stringify(snapshotResult, null, 2));

console.log('\nClosing browser...');
const closeResult = await browserExec('close', []);
console.log('Close result:', JSON.stringify(closeResult, null, 2));
