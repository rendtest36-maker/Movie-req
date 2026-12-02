// convert-session.js
const fs = require('fs');
const credsPath = process.argv[2] || './session/creds.json';
const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
const b64 = Buffer.from(JSON.stringify(creds)).toString('base64');
console.log('\n=== Copy this to SESSION_ID ===');
console.log('YASIYA-MD=' + b64 + '\n');
